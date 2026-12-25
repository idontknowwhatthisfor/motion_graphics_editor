/** Shown when a save would overwrite work another window saved. It stays until the user picks. */
import { useState } from "react";
import { goHome, openProject, saveAsCopy, saveProject } from "./api";
import { setUI, useUI } from "./state";

export function ConflictDialog() {
  const name = useUI((s) => s.projectName);
  const kind = useUI((s) => s.conflict);
  const [busy, setBusy] = useState(false);
  const act = (job: () => Promise<unknown>) => async () => {
    setBusy(true);
    await job().catch(() => undefined);
    setBusy(false);
  };
  const discard = async () => {
    // The question stays up until the other version is here: an edit made before that would be lost.
    if (kind === "changed" && (await openProject(name))) return;
    setUI({ saveState: "saved" });
    await goHome();
  };
  return (
    <div className="modal-bg">
      <div className="modal" role="alertdialog" data-testid="conflict-dialog" onKeyDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <strong>{kind === "gone" ? "This project is no longer in its folder" : "This project was changed in another window"}</strong>
        </div>
        <div className="pad">
          {kind === "gone" ? (
            <p>The folder of <strong>{name}</strong> was moved, renamed or put in the Trash. Your work is still open here but not saved.</p>
          ) : (
            <>
              <p><strong>{name}</strong> was saved from another window or browser tab after you opened it here. Saving now would overwrite that work, so saving has stopped.</p>
              <p className="muted">Keep both saves your version as a new project. Replace keeps the other version under Versions.</p>
            </>
          )}
        </div>
        <div className="modal-foot">
          <button disabled={busy} onClick={act(discard)}>{kind === "gone" ? "Close without saving" : "Use the other version"}</button>
          {kind === "changed" && <button disabled={busy} onClick={act(() => saveProject({ force: true }))}>Replace it with mine</button>}
          <button className="primary" autoFocus disabled={busy} onClick={act(kind === "gone" ? () => saveProject({ force: true }) : saveAsCopy)}>
            {kind === "gone" ? "Save it again" : "Keep both"}
          </button>
        </div>
      </div>
    </div>
  );
}
