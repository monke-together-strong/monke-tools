function unwrapQuotedValue(value: string) {
  if (value.length >= 2) {
    const [first] = value;
    const last = value.at(-1);

    if ((first === `"` && last === `"`) || (first === `'` && last === `'`)) {
      return value.slice(1, -1);
    }
  }

  return value;
}

/** Loads an env file without overriding set variables. Returns false when the file is missing. */
export async function loadEnvFileIfPresent(filePath: string) {
  let content: string;

  try {
    content = await Bun.file(filePath).text();
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") {
      return false;
    }

    throw cause;
  }

  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();

    if (trimmed === "" || trimmed.startsWith("#") || !trimmed.includes("=")) {
      continue;
    }

    const separatorIndex = trimmed.indexOf("=");
    const rawKey = trimmed.slice(0, separatorIndex);
    const normalizedKey = rawKey.replace(/^export\s+/u, "").trim();

    if (normalizedKey === "" || process.env[normalizedKey] !== undefined) {
      continue;
    }

    const rawValue = trimmed.slice(separatorIndex + 1);
    process.env[normalizedKey] = unwrapQuotedValue(rawValue.trim());
  }

  return true;
}

export function getFirstEnvValue(names: string[]) {
  return names
    .map((name) => process.env[name])
    .find((value) => value !== undefined && value !== "");
}
