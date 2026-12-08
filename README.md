# mnemonic

A graph-based UI for building agent orchestrations as **context graphs**.

```bash
npm install
npm run dev
```

<http://localhost:5173>

![](screenshot.png)

### Local Hugging Face models

With Docker running, enable **Settings → Hugging Face → Download and run models locally** and enter a repository ID. For `caveman-so/caveling-2-mini-GSQ-RCO-GGUF`, the downloader selects IQ2_S (9.28 GB). For GGUF repositories it chooses the smallest complete text-model variant by total weight size, including every shard of that variant. Draft and vision weights are optional and skipped.

Select the downloaded model on a Hugging Face node. Local nodes run in the Docker sandbox and use an offline model container with a read-only cache. For sketch input, select a Transformers vision-language model such as SmolVLM-Instruct, attach the image to its input context, and connect its text output to the CAD step. GGUF uses llama.cpp with an 8,192-token context and supports text chat and model-provided tool calling. **Use GPU** selects the NVIDIA CUDA image. The default uses CPU. The first run builds the runtime image. Before each tool follow-up, the worker counts the prompt tokens and reserves room for the reply. When space runs low, it omits older completed exchanges together and can shorten large tool outputs. Retained calls keep their original executable arguments. For incomplete or malformed GGUF tool calls, the worker discards the generated batch and asks for one shorter operation. This regeneration can use up to 2,048 output tokens by default, within the remaining context and any explicit output limit.

Pix2Struct accepts one image per request through its native image processor. With `google/pix2struct-base`, any supplied text starts the decoder output. Google publishes this checkpoint for fine-tuning, and its output can resemble webpage markup. For a prose description of a sketch, use an instruction-tuned vision-language model. [Pix2Struct model card](https://huggingface.co/google/pix2struct-base)

BLIP image-captioning checkpoints accept one image per request through their image processor. They generate a short caption from the image. The node's text and system instructions do not steer BLIP's caption. For detailed CAD geometry descriptions, use an instruction-tuned vision-language checkpoint and inspect its output before modeling. [BLIP model card](https://huggingface.co/Salesforce/blip-image-captioning-large)

For a local MCP such as FreeCAD, keep its usual localhost URL and authorization in the node’s tool settings. When the tool is enabled, Mnemonic discovers its selected functions on the host and relays calls from that sandbox run. The sandbox’s default bridge network setting supports this mode.

### Claude Code connection

Install the official [Claude Code CLI](https://code.claude.com/docs/en/setup) on the machine running Mnemonic. Open **Settings → Anthropic → Connect** to run its login flow in an embedded terminal. Open the login link in your browser and paste a code into the terminal if requested. Use **Check status** after installing the CLI or signing in externally.

Claude Code stores and refreshes its own credentials; Mnemonic does not copy subscription tokens into its settings. This uses the backend machine’s Claude Code account and configuration directory (`CLAUDE_CONFIG_DIR`, when set). Disconnect signs that account out, including other CLI sessions sharing its credentials. Closing Settings or the terminal cancels an unfinished login. Reverse proxies must forward WebSocket upgrades and preserve the browser’s Host/Origin relationship.

After connecting, select **Anthropic** on an inference node. The model dropdown is fetched from your signed-in Claude Code session through the official Agent SDK, including display names. The list is cached for up to one minute and refreshed after authentication changes. Available models and usage limits depend on your account. Node prompts, system instructions, attached text/images/PDFs, fetched links, output counts, loops, timeouts, cancellation, and traces use the same graph execution path as other providers. Off thinking requests disabled thinking where the selected model supports it; minimal maps to low effort.

Enabled custom, MCP, and workspace tools are exposed to the CLI through a temporary authenticated loopback MCP bridge. Built-in shell/file tools, user hooks, and unrelated MCP servers are excluded. Web search uses Claude Code’s WebSearch tool; allowed-domain filters are rejected because the CLI cannot enforce them. Anthropic execution runs on the backend machine and currently requires **Run in a sandbox** to be off; sandboxed requests fail explicitly. No Claude subscription tokens are copied into a container or used to call the model API directly.
