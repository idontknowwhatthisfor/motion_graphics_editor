/**
 * What the window shows when drawing the interface fails. Without it React
 * removes everything and leaves an empty window, with autosave and
 * save-on-close gone too. The project itself is still in memory here, so it
 * keeps being saved, and the interface is tried again after every change to
 * the project (an undo here, or a fix from Claude).
 */
import { Component, useEffect, type ErrorInfo, type ReactNode } from "react";
import { goHome, saveBeforeClose, saveProject } from "./api";
import { ConflictDialog } from "./ConflictDialog";
import { native } from "./native";
import { editor, getUI, useEditorRevision, useUI } from "./state";

export class CrashBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  private off?: () => void;

  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e : new Error(String(e)) };
  }
  componentDidCatch(e: unknown, info: ErrorInfo) {
    console.error("The editor interface crashed:", e, info.componentStack);
  }
  componentDidMount() {
    this.off = editor.subscribe(this.retry);
  }
  componentWillUnmount() {
    this.off?.();
  }
  private retry = () => {
    if (this.state.error) this.setState({ error: null });
  };
  render() {
    return this.state.error ? <CrashScreen error={this.state.error} retry={this.retry} /> : this.props.children;
  }
}

function CrashScreen({ error, retry }: { error: Error; retry: () => void }) {
  useEditorRevision();
  const saveState = useUI((s) => s.saveState);
  const inEditor = useUI((s) => s.screen === "editor");

  useEffect(() => {
    const save = () => (getUI().saveState === "saved" ? Promise.resolve(true) : saveProject());
    save();
    const t = setInterval(() => {
      if (getUI().saveState !== "saving") save();
    }, 5000);
    const off = native?.onMenu((id) => {
      if (id === "flush-save") saveBeforeClose().finally(() => native?.flushed());
    });
    return () => {
      clearInterval(t);
      off?.();
    };
  }, []);

  const pending = editor.pendingChangeSets[editor.pendingChangeSets.length - 1];
  // A version is saved first, so a rejected change set can still be brought back.
  const reject = async () => {
    if (await saveProject({ version: true })) editor.rejectChangeSet(pending.id);
  };
  return (
    <div className="crash" data-testid="crash" role="alert">
      {inEditor && saveState === "conflict" && <ConflictDialog />}
      <h1>The editor could not draw this project</h1>
      <p>
        Your project is still open{inEditor && (saveState === "saved" ? " and saved" : saveState === "offline" ? ", but saving it failed. Do not close this window" : saveState === "conflict" ? ", but another window changed it" : ", saving it now")}.
        Something in it cannot be drawn.{pending || editor.canUndo ? " Undoing the last edits usually brings the editor back." : " An older copy may be in the versions folder of this project."}
      </p>
      <pre>{error.message}</pre>
      <div className="row">
        {pending && <button onClick={reject}>Reject Claude's edits: {pending.name}</button>}
        {editor.canUndo && <button onClick={() => editor.undo()}>Undo last change</button>}
        <button className="primary" onClick={retry}>Try again</button>
        {inEditor && <button onClick={() => goHome().finally(retry)}>Projects</button>}
      </div>
    </div>
  );
}
