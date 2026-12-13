/// <reference types="svelte" />
/// <reference types="vite/client" />

/** Build-time constant (vite.config.ts `define`): true only for a
 *  Simulator-driver build (VITE_SIMTEST=1). See src/lib/simTest.ts. */
declare const __SIMTEST__: boolean;

/** Build-time constant (vite.config.ts `define`): the git commit the bundle
 *  was built from, "+dirty" if uncommitted changes. See src/lib/testLog.ts. */
declare const __GIT_SHA__: string;

declare module "*.wav" {
  const url: string;
  export default url;
}

declare module "*.mp3" {
  const url: string;
  export default url;
}
