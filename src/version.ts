declare const __SDK_VERSION__: string;

/** What every batch says about its sender. The version comes from package.json at build time. */
export const SDK = { name: "@metriquee/node", version: __SDK_VERSION__, language: "javascript" } as const;
