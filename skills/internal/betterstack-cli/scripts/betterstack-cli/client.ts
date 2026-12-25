import { array, literal, number, object, string } from "zod";
import type { ZodType } from "zod";

import { BetterStackCliError, BetterStackInvalidResponseError } from "./errors";

interface QueryCredentials {
  password: string;
  url: string;
  username: string;
}

const REQUEST_TIMEOUT_MS = 30_000;

const sourceSchema = object({
  attributes: object({
    data_region: string(),
    name: string(),
    table_name: string(),
    team_id: number(),
    team_name: string()
  }),
  id: string(),
  type: literal("source").optional()
});

const paginationSchema = object({
  first: string().optional(),
  last: string().optional(),
  next: string().nullish(),
  prev: string().nullish(),
  total_count: number().optional()
}).optional();

const sourceResponseSchema = object({ data: sourceSchema });
const sourcesResponseSchema = object({ data: array(sourceSchema), pagination: paginationSchema });

const connectionsResponseSchema = object({
  data: array(
    object({
      attributes: object({
        host: string(),
        port: number(),
        team_ids: array(number()),
        team_names: array(string()),
        username: string()
      }),
      id: string().optional(),
      type: literal("connection").optional()
    })
  ),
  pagination: paginationSchema
});

export class BetterStackClient {
  constructor(private readonly token: string) {}

  getSource(id: number) {
    return this.#requestMetadata(
      `https://telemetry.betterstack.com/api/v1/sources/${id}`,
      sourceResponseSchema
    );
  }

  listSources(page?: number, perPage?: number) {
    const url = new URL("https://telemetry.betterstack.com/api/v1/sources");

    if (page !== undefined) {
      url.searchParams.set("page", String(page));
    }

    if (perPage !== undefined) {
      url.searchParams.set("per_page", String(perPage));
    }

    return this.#requestMetadata(url.toString(), sourcesResponseSchema);
  }

  listConnections(page?: number, perPage?: number) {
    const url = new URL("https://telemetry.betterstack.com/api/v1/connections");

    if (page !== undefined) {
      url.searchParams.set("page", String(page));
    }

    if (perPage !== undefined) {
      url.searchParams.set("per_page", String(perPage));
    }

    return this.#requestMetadata(url.toString(), connectionsResponseSchema);
  }

  static async runQuery(credentials: QueryCredentials, query: string) {
    const response = await fetch(credentials.url, {
      body: query,
      headers: {
        Authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`,
        "Content-Type": "text/plain"
      },
      method: "POST",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    assertOk(response);

    return await response.text();
  }

  async #requestMetadata<T>(url: string, schema: ZodType<T>) {
    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${this.token}`
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });

    assertOk(response);

    try {
      return schema.parse(await response.json());
    } catch {
      throw new BetterStackInvalidResponseError();
    }
  }
}

export function normalizeQueryUrl(input: string) {
  const schemeMatch = /^(?<scheme>[a-z][a-z\d+.-]*):\/\//iu.exec(input);

  if (schemeMatch) {
    if (schemeMatch.groups?.scheme?.toLowerCase() !== "https") {
      throw new BetterStackCliError("Better Stack query URL must use HTTPS.");
    }

    return input;
  }

  const separator = input.includes("?") ? "&" : "?";

  return `https://${input}${separator}output_format_pretty_row_numbers=0`;
}

function assertOk(response: Response) {
  if (!response.ok) {
    throw new BetterStackCliError(`Better Stack API request failed with HTTP ${response.status}.`);
  }
}
