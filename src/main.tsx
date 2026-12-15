import { createRoot } from "react-dom/client";
import { App } from "./ui/App";
import { CrashBoundary } from "./ui/CrashScreen";
import "./ui/styles.css";

createRoot(document.getElementById("app")!).render(
  <CrashBoundary>
    <App />
  </CrashBoundary>,
);
