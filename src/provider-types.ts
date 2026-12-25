export type ProviderKind = "go" | "openai" | "responses" | "anthropic" | "gemini";
export interface ProviderConnection {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  auth: "bearer" | "x-api-key" | "x-goog-api-key" | "api-key" | "none";
  images: "auto" | "text" | "image";
}
export type ProviderDraft = Omit<ProviderConnection, "id"> & { id?: string; apiKey?: string };

const SECRET = /(?:^|[^\w])(?:sk[-_][\w-]{8,}|AIza[\w-]{16,}|Bearer\s+\S+|eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:access[_-]?token|api[_-]?key)\s*[=:])/iu;
export function resemblesApiKey(value: string) { return SECRET.test(value); }
