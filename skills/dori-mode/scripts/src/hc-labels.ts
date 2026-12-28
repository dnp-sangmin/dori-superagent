import type { SessionRef } from "../../../../src/runtime/types.ts";
import type { Runner } from "./run.ts";

/** The labels dori gave an hc terminal; none for herdr, or when hc cannot say. hc gives old ids out again after a restart. */
export const hcLabels = async (run: Runner, ref: SessionRef): Promise<Readonly<Record<string, string>>> => {
  if (ref.runtime !== "hc") return {};
  const got = await run(["hc", "--json", "get", ref.id]);
  return got.code === 0 ? ((JSON.parse(got.out) as { labels?: Record<string, string> }).labels ?? {}) : {};
};
