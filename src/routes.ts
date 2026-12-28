// Route templates are sent in one form for every framework: `/api/orders/{id}`.

/** Express, Fastify and NestJS: `/api/orders/:id(\\d+)`, `/users{/:id}`, `/files/*path`. */
export function normalizeColonRoute(route: string | null | undefined): string | null {
  if (!route) return null;
  let result = "";
  let i = 0;
  while (i < route.length) {
    const char = route[i]!;
    const name = /^[\w$]+/.exec(route.slice(i + 1))?.[0];
    if (char === "\\" && i + 1 < route.length) {
      result += route[i + 1];
      i += 2;
    } else if ((char === ":" || char === "*") && name) {
      result += char === ":" ? `{${name}}` : `{*${name}}`;
      i = skipPattern(route, i + 1 + name.length);
      // Optional and repeated parameters: `:id?`, `:path+`.
      if (/[?+*]/.test(route[i] ?? "")) i++;
    } else if (char === "{" || char === "}") {
      // An optional group. Its content is part of the template, the braces are not.
      i++;
    } else {
      result += char;
      i++;
    }
  }
  return slashes(result);
}

/** Next.js: `/blog/[slug]`, `/docs/[...path]`, `/docs/[[...path]]`. */
export function normalizeBracketRoute(route: string | null | undefined): string | null {
  if (!route) return null;
  return slashes(
    route.replace(/\[{1,2}(\.{3})?([^[\]]+)\]{1,2}/g, (_, all, name) => `{${all ? "*" : ""}${name}}`),
  );
}

// The end of the parenthesised pattern that starts at `start`, or `start` when there is none.
function skipPattern(route: string, start: number): number {
  if (route[start] !== "(") return start;
  let depth = 0;
  for (let i = start; i < route.length; i++) {
    if (route[i] === "\\") i++;
    else if (route[i] === "(") depth++;
    else if (route[i] === ")" && --depth === 0) return i + 1;
  }
  return route.length;
}

function slashes(route: string): string | null {
  if (!route.trim()) return null;
  return "/" + route.replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/");
}
