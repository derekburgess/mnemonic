"""One node's model lifetime. JSON lines on stdout; library logs on stderr."""
import json
import os
import sys
import time
import traceback
import uuid
import threading
import inspect
import re
import base64
import io

protocol = sys.stdout
sys.stdout = sys.stderr


def send(**payload):
    protocol.write(json.dumps(payload) + "\n")
    protocol.flush()


def download_progress(tqdm, report):
    """Keep byte accounting independent of tqdm's disabled/non-TTY counter."""
    class Progress(tqdm):
        def __init__(self, *args, **kwargs):
            self.download_bytes = kwargs.get("initial", 0)
            self.last_report = 0.0
            super().__init__(*args, **kwargs)
            self.report_bytes(force=True)

        def report_bytes(self, force=False):
            now = time.monotonic()
            if force or now - self.last_report >= 0.25:
                self.last_report = now
                report(int(self.download_bytes))

        def update(self, n=1):
            self.download_bytes += n
            result = super().update(n)
            self.report_bytes()
            return result

        def close(self):
            self.report_bytes(force=True)
            return super().close()

    return Progress


def gguf_weights(files):
    """Choose one complete text-model quantization, including all of its shards."""
    variants = {}
    for info in files:
        name = info.filename
        if not name.lower().endswith(".gguf"):
            continue
        if re.search(r"(?:^|[/_.-])(?:mmproj|dspark|mtp|draft|adapter|imatrix|projector|vocab|vision)(?:[/_.-]|$)", name, re.I):
            continue
        shard = re.fullmatch(r"(.+)-(\d{5})-of-(\d{5})\.gguf", name, re.I)
        key, part, count = (shard[1], int(shard[2]), int(shard[3])) if shard else (name, 1, 1)
        variants.setdefault((key, count), {})[part] = info
    complete = [
        [parts[n] for n in range(1, count + 1)]
        for (_, count), parts in variants.items()
        if count > 0 and len(parts) == count and min(parts) == 1 and max(parts) == count
    ]
    if not complete:
        raise ValueError("Choose a repository with full Transformers safetensors weights or a complete GGUF text model.")
    return min(complete, key=lambda group: (sum(f.file_size for f in group), group[0].filename))


def describe_error(error, phase):
    message = str(error)
    low = message.lower()
    if "out of memory" in low and ("cuda" in low or "mps" in low):
        return "GPU out of memory. Choose a smaller model or free GPU memory. " + message
    if isinstance(error, MemoryError) or "cannot allocate memory" in low or "not enough memory" in low:
        return "Insufficient RAM to run this model. Choose a smaller model or free system memory. " + message
    if "no space left" in low:
        return "Model download failed: insufficient disk space. Free space in the model cache. " + message
    if isinstance(error, ImportError):
        return "The local model runtime image has missing or incompatible dependencies. Rebuild the runtime image and retry. " + message
    return phase + " failed: " + message


def image_attachment(part):
    from PIL import Image, ImageOps

    image_url = part.get("image_url")
    url = image_url.get("url") if isinstance(image_url, dict) else image_url
    if not isinstance(url, str) or not re.match(r"^data:image/[\w.+-]+;base64,", url, re.I):
        raise ValueError("The offline vision model requires an embedded image attachment.")
    try:
        data = base64.b64decode(url.partition(",")[2], validate=True)
        with Image.open(io.BytesIO(data)) as image:
            return ImageOps.exif_transpose(image).convert("RGB")
    except (ValueError, OSError, Image.DecompressionBombError) as error:
        raise ValueError("Could not decode the image attachment. Try a valid PNG or JPEG.") from error


def prepare_messages(messages, vision, *, image_first=False):
    for message in messages:
        content = message.get("content")
        if vision and isinstance(content, str):
            message["content"] = [{"type": "text", "text": content}]
        elif isinstance(content, list):
            parts = []
            for part in content:
                if part.get("type") == "text":
                    parts.append({"type": "text", "text": part["text"]})
                elif part.get("type") == "image_url" and vision:
                    parts.append({"type": "image", "image": image_attachment(part)})
                elif part.get("type") == "image_url":
                    raise ValueError("This local model accepts text only. Select a Transformers vision-language model for image attachments.")
                else:
                    raise ValueError("Unsupported local attachment. Use text or attach a raster image to a vision-language model.")
            # Idefics3 was trained with the image before its question. Convert the
            # node's leading prompt plus attachments, preserving interleaved prompts.
            if (image_first and message["role"] == "user" and len(parts) > 1 and parts[0]["type"] == "text"
                    and all(p["type"] == "image" for p in parts[1:])):
                parts = [*parts[1:], parts[0]]
            message["content"] = parts if vision else "\n".join(p["text"] for p in parts)
        for call in message.get("tool_calls", []):
            args = call["function"].get("arguments")
            if isinstance(args, str):
                call["function"]["arguments"] = json.loads(args)


def pix2struct_inputs(processor, messages):
    if [m["role"] for m in messages] not in (["user"], ["system", "user"]):
        raise ValueError("Pix2Struct expects one image per request and supports single-turn inference.")
    parts = [part for message in messages for part in message["content"]]
    images = [p["image"] for p in parts if p["type"] == "image"]
    if len(images) != 1:
        raise ValueError("Pix2Struct requires exactly one image attachment.")
    text = "\n".join(p["text"] for p in parts if p["type"] == "text" and p["text"].strip())
    return processor(images=images[0], text=text or None, return_tensors="pt")


def caption_inputs(processor, messages):
    if [m["role"] for m in messages] not in (["user"], ["system", "user"]):
        raise ValueError("This image captioning model supports one image per request.")
    parts = [part for message in messages for part in message["content"]]
    images = [part["image"] for part in parts if part["type"] == "image"]
    if len(images) != 1:
        raise ValueError("This image captioning model requires exactly one image attachment.")
    return processor(images=images[0], return_tensors="pt")


def main():
    parent = os.getppid()
    def watch_parent():
        while True:
            time.sleep(1)
            if os.getppid() != parent:
                os._exit(1)
    threading.Thread(target=watch_parent, daemon=True).start()
    phase = "Preparing"
    try:
        config = json.loads(sys.stdin.readline())
        send(phase=phase)
        repo = config["model"]
        repo_root = os.path.join(config["cache"], "models--" + repo.replace("/", "--"))
        marker_path = os.path.join(repo_root, ".mnemonic-ready.json")
        if config.get("mode") == "download":
            phase = "Checking files"
            send(phase=phase)
            from huggingface_hub import snapshot_download, hf_hub_download
            from huggingface_hub.utils import tqdm

            if "dry_run" not in inspect.signature(snapshot_download).parameters:
                raise ImportError("The installed Hugging Face Hub version is too old; update the local model environment.")
            token = config.get("token") or False
            common = dict(repo_id=repo, cache_dir=config["cache"], token=token)
            # Select one weight format; never download duplicate PyTorch/TF/GGUF copies.
            patterns = ["*.json", "*.jinja", "*.txt", "*.model", "*.tiktoken", "*.safetensors"]
            files = snapshot_download(**common, allow_patterns=patterns, dry_run=True)
            names = {f.filename for f in files}
            metadata = {"format": "transformers"}
            sharded = "model.safetensors.index.json" in names and any(
                name.endswith(".safetensors") and "/" not in name and name != "adapter_model.safetensors" for name in names
            )
            if "config.json" not in names or ("model.safetensors" not in names and not sharded):
                files = gguf_weights(snapshot_download(**common, allow_patterns=["*.gguf", "*.GGUF"], dry_run=True))
                metadata = {"format": "gguf", "entrypoint": files[0].filename}
            total = sum(f.file_size for f in files)
            completed = sum(f.file_size for f in files if not f.will_download)
            phase = "Downloading"
            send(phase=phase, downloaded=completed, total=total)

            for info in files:
                # Capture each file's offset; resumed HTTP transfers include their initial bytes.
                offset, file_size = completed, info.file_size if info.will_download else 0
                Progress = download_progress(tqdm, lambda count, offset=offset, file_size=file_size:
                    send(phase="Downloading", downloaded=offset + min(file_size, max(0, count)), total=total))
                hf_hub_download(**common, revision=info.commit_hash, filename=info.filename, tqdm_class=Progress)
                if info.will_download:
                    completed += info.file_size
                send(phase=phase, downloaded=completed, total=total)
            revision = files[0].commit_hash
            with open(marker_path + ".tmp", "w") as marker:
                json.dump({**metadata, "model": repo, "revision": revision, "files": [{"name": f.filename, "size": f.file_size} for f in files]}, marker)
            os.replace(marker_path + ".tmp", marker_path)
            send(phase="Ready")
            # Parent confirms completion and removes the download container.
            sys.stdin.read()
            return
        else:
            try:
                with open(marker_path) as marker:
                    manifest = json.load(marker)
                snapshot = os.path.join(repo_root, "snapshots", manifest["revision"])
                if manifest["model"] != repo or not all(os.path.getsize(os.path.join(snapshot, f["name"])) == f["size"] for f in manifest["files"]):
                    raise ValueError("Incomplete cache")
            except (OSError, KeyError, ValueError):
                raise ValueError("Download this model in Settings > Hugging Face before running the node.")
        if manifest.get("format") == "gguf":
            from gguf_runtime import serve
            name = manifest["entrypoint"]
            if not any(f["name"] == name for f in manifest["files"]) or not name.lower().endswith(".gguf"):
                raise ValueError("GGUF model file is missing from the cache manifest.")
            phase = "Loading"
            send(phase=phase)
            serve(os.path.join(snapshot, name), repo, config.get("useGpu"), send)
            return
        import torch
        from transformers import AutoConfig, AutoModelForCausalLM, AutoModelForImageTextToText, AutoProcessor, AutoTokenizer
        phase = "Loading"
        send(phase=phase)
        offline = dict(local_files_only=True, trust_remote_code=False)
        model_config = AutoConfig.from_pretrained(snapshot, **offline)
        vision = type(model_config) in AutoModelForImageTextToText._model_mapping
        if vision:
            model_class = AutoModelForImageTextToText
            processor = AutoProcessor.from_pretrained(snapshot, **offline)
            tokenizer = processor.tokenizer
        else:
            model_class = AutoModelForCausalLM
            processor = tokenizer = AutoTokenizer.from_pretrained(snapshot, **offline)
        pix2struct = model_config.model_type == "pix2struct"
        captioning = model_config.model_type == "blip"
        if not pix2struct and not captioning:
            if not processor.chat_template:
                processor.chat_template = tokenizer.chat_template
            if not processor.chat_template:
                raise ValueError("This model has no chat template. Select a chat/instruction model with a chat template.")
        if config.get("useGpu") and not torch.cuda.is_available():
            raise RuntimeError("GPU was requested but CUDA is unavailable in the container. Check Docker GPU support or turn off Use GPU in Settings.")
        device = "cuda" if torch.cuda.is_available() else "mps" if torch.backends.mps.is_available() else "cpu"
        model = model_class.from_pretrained(snapshot, config=model_config, **offline,
                                            use_safetensors=True, dtype="auto", device_map=device)
        model.eval()
        def resources():
            metrics = {"device": device}
            try:
                import resource
                metrics["peakMemoryBytes"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if sys.platform == "darwin" else 1024)
            except ImportError:
                pass
            if device == "cuda":
                metrics["peakGpuMemoryBytes"] = torch.cuda.max_memory_allocated()
            return metrics
        send(phase="Ready", resources=resources())
        for line in sys.stdin:
            request = json.loads(line)
            phase = "Inference"
            try:
                body = request["body"]
                messages = body["messages"]
                prepare_messages(messages, vision, image_first=model_config.model_type == "idefics3")
                tools = body.get("tools")
                if tools and not getattr(tokenizer, "response_template", None):
                    raise ValueError("This model has no Transformers tool-response parser. Remove tools from this node or select a model with a response template supporting tools.")
                if pix2struct:
                    inputs = pix2struct_inputs(processor, messages)
                    prefix = inputs.get("decoder_input_ids")
                    prefix_length = prefix.shape[-1] if prefix is not None else 0
                    if prefix is not None and not prefix_length:
                        inputs.pop("decoder_input_ids")
                        inputs.pop("decoder_attention_mask", None)
                    input_count = int(inputs["attention_mask"].sum()) + prefix_length
                    # generate prepends the decoder start token unless the prefix already starts with it.
                    prepend_start = not prefix_length or prefix[0, 0].item() != model.generation_config.decoder_start_token_id
                    output_start = prefix_length + int(prepend_start)
                elif captioning:
                    inputs = caption_inputs(processor, messages)
                    input_count = 0
                    output_start = 1
                else:
                    inputs = processor.apply_chat_template(messages, tools=tools, add_generation_prompt=True,
                                                           tokenize=True, return_dict=True, return_tensors="pt")
                    input_count = inputs["input_ids"].shape[-1]
                    output_start = 1 if model.config.is_encoder_decoder else input_count
                inputs = inputs.to(model.device)
                limit = int(body.get("max_tokens") or 1024)
                context = getattr(model.config.get_text_config(), "max_position_embeddings", None)
                if isinstance(context, int) and not model.config.is_encoder_decoder:
                    limit = min(limit, context - input_count)
                if limit <= 0:
                    raise ValueError("Input exceeds this model's context window. Shorten the node input.")
                last_report = None
                def report_generation(ids, scores, **kwargs):
                    nonlocal last_report
                    now = time.monotonic()
                    if last_report is None or now - last_report >= 3:
                        send(phase="Generating", resources={"device": device, "generatedTokens": ids.shape[-1] - output_start,
                                                           "maxTokens": limit})
                        last_report = now
                    return False  # Observe decoding without changing its stopping conditions.

                send(phase="Generating", resources={"device": device, "generatedTokens": 0, "maxTokens": limit})
                # Pix2Struct's pretrained config disables KV caching. Reusing the cache
                # during inference avoids recomputing the entire decoder prefix at every token.
                with torch.inference_mode():
                    pad_token = tokenizer.pad_token_id if tokenizer.pad_token_id is not None else tokenizer.eos_token_id
                    output = model.generate(**inputs, max_new_tokens=limit, do_sample=False,
                                            stopping_criteria=[report_generation], **({"use_cache": True} if pix2struct else {}),
                                            **({"no_repeat_ngram_size": 3} if captioning else {}),
                                            **({} if captioning else {"pad_token_id": pad_token}))
                generated = output[0, output_start:]
                if getattr(tokenizer, "response_template", None):
                    message = tokenizer.parse_response(generated, prefix=inputs["input_ids"][0], tools=tools)
                else:
                    message = {"role": "assistant", "content": tokenizer.decode(generated, skip_special_tokens=True)}
                if vision and not (message.get("content") or "").strip() and not message.get("tool_calls"):
                    raise ValueError("The vision model returned no description. Try a more specific question or a checkpoint trained for image captioning.")
                for call in message.get("tool_calls", []):
                    call.setdefault("id", "call_" + uuid.uuid4().hex)
                    call.setdefault("type", "function")
                    args = call["function"].get("arguments", {})
                    if not isinstance(args, str):
                        call["function"]["arguments"] = json.dumps(args)
                send(phase="Running", resources=resources())
                send(id=request["id"], result={"id": "local_" + uuid.uuid4().hex, "object": "chat.completion",
                     "created": int(time.time()), "model": repo,
                     "choices": [{"index": 0, "message": message, "finish_reason": "tool_calls" if message.get("tool_calls") else "length" if len(generated) >= limit else "stop"}],
                     "usage": {"prompt_tokens": input_count, "completion_tokens": len(generated), "total_tokens": input_count + len(generated)}})
                del inputs, output, generated
            except Exception as error:
                send(id=request["id"], error=describe_error(error, phase))
                traceback.print_exc(file=sys.stderr)
                # Parent tears down the worker, including after a failed generation.
                break
    except Exception as error:
        send(error=describe_error(error, phase))
        traceback.print_exc(file=sys.stderr)


if __name__ == "__main__":
    main()
