export interface PreparedSuite {
  cases: { assertions: string[]; id: string; prompt: string }[];
  controls: { answer: string; case: string; mustFail: number[] }[];
  files: ReadonlyMap<string, string>;
  name: string;
  read?: string | undefined;
  runs: number;
}

export interface Provider {
  apiKey: string;
  baseUrl: string;
  model: string;
}
