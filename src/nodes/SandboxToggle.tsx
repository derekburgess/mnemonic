import { Icon } from "../icons";
import { useEffect, useState } from "react";
import { fetchSandboxStatus, type SandboxStatus } from "../api";

/**
 * Runs the step in an ephemeral container instead of in the proxy's own process.
 *
 * Whether that is possible is a fact about the proxy, not about any one step, so it is asked
 * with concurrent requests shared across nodes. Don't retain a failed startup check forever.
 */
let asked: Promise<SandboxStatus> | null = null;
const sandboxStatus = () => (asked ??= fetchSandboxStatus().finally(() => { asked = null; }));

export function SandboxToggle({ onConfigure, on, onChange, required = false, unavailable = false }: { onConfigure: () => void; on: boolean; required?: boolean; unavailable?: boolean; onChange: (v: boolean) => void }) {
  const [status, setStatus] = useState<SandboxStatus | null>(null);

  useEffect(() => {
    let live = true;
    void sandboxStatus().then((s) => live && setStatus(s));
    return () => {
      live = false;
    };
  }, [on]);

  const available = status?.available ?? false;
  // This is the node's execution preference, not a reflection of Docker's current health.
  // The server checks availability at run time and never falls back to host execution.
  const locked = required;

  return (
    <div className="stack">
      <div className="sandbox-row sandbox-controls nodrag">
        <div className="sandbox-main-row">
          <label
            className={`sandbox-control sandbox-main-control${on ? " on" : ""}${locked ? " locked" : ""}`}
          >
            <span>Run in a sandbox{required ? " (Required)" : ""}</span>
            <span className="skip sandbox">
              <input
                type="checkbox"
                checked={on}
                disabled={locked || (unavailable && !on)}
                onChange={(e) => onChange(e.target.checked)}
              />
              <span className="track" aria-hidden="true" />
            </span>
          </label>
          <button className="icon sandbox-config-open" aria-label="Sandbox configuration" onClick={onConfigure}><Icon name="gear" size={13} /></button>
        </div>

      </div>

      {/* A step that asked to be contained and cannot be will fail rather than quietly run on
          the host, so the reason belongs here, before it is run. */}
      {on && status && !available && <p className="ws-note nodrag">{status.reason}</p>}
    </div>
  );
}
