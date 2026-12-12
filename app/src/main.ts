import { mount } from "svelte";
import "./app.css";
import App from "./App.svelte";

const target = document.getElementById("app");
if (!target) throw new Error("#app element not found");

const app = mount(App, { target });

// Simulator driver: only in a VITE_SIMTEST=1 build (see lib/simTest.ts).
if (__SIMTEST__) {
  void import("./lib/simTest").then((m) => m.installSimTest());
}

export default app;
