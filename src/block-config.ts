export function isBlockEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.VS_BLOCK ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Explicit off wins even for the goose block-plugin command. */
export function isBlockExplicitlyOff(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.VS_BLOCK ?? "").trim().toLowerCase();
  return v === "0" || v === "false" || v === "off" || v === "no";
}
