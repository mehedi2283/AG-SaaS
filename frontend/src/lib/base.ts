// Next handles Link and router navigation. Prefix direct browser requests separately.
export const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";
export const development = basePath === "/development";
