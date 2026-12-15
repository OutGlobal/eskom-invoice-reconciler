const PUBLIC_APP_PATHS = new Set(["/", "/login", "/reset-password"]);

export function isPublicAppPath(pathname: string): boolean {
  return PUBLIC_APP_PATHS.has(pathname);
}
