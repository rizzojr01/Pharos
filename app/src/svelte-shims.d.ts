/// <reference types="svelte" />
/// <reference types="vite/client" />

/** Build-time constant (vite.config.ts `define`): true only for a
 *  Simulator-driver build (VITE_SIMTEST=1). See src/lib/simTest.ts. */
declare const __SIMTEST__: boolean;

declare module "*.wav" {
  const url: string;
  export default url;
}

declare module "*.mp3" {
  const url: string;
  export default url;
}
