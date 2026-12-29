import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/shell.css";
import "./styles/bridge.css";
import "./styles/pages.css";
import "./styles/control.css";
import "./styles/leads.css";
import "./styles/run-live.css";
import "./styles/decisions.css";
import "./styles/attachments.css";
import "./styles/viewer.css";
import "./styles/voice.css";
import "./styles/settings.css";
import "./styles/find.css";
import "./styles/changes.css";
import "./styles/actions.css";
import "./styles/phone.css";
import "./styles/lock.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { watchAway } from "./lib/away.ts";
import { watchScreen } from "./lib/phone.ts";
import { start } from "./lib/store.ts";

watchAway();
watchScreen();
start();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
