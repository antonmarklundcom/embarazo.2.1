import type { DirectoryListing } from "../types";
import { publishedOnly } from "./gate";
import directoryData from "./directory.json";

// The directory's published listings, on their own so a client component can
// ask "is there anything behind /directorio?" without importing the whole
// content source (`lib/wordpress.ts` also loads every article).
// `getDirectory()` returns this same array, so the "Cerca tuyo" tab, the
// directory API and every link to the directory agree on what is published.

// G1 content ops, plan item 1.9: validated at BUILD time only — a malformed
// listing fails `npm run validate:content` (run by `prebuild`, so the build
// stops, naming the file and the entry) and lib/seed/seedContent.test.ts. Not
// here, which put the schemas and zod in the browser bundle.

// Placeholder gate (BUILD-PLAN Z1): invented businesses with non-working +595
// numbers never reach a user. Entries appear once they carry real data.
// Unchanged: this filter is about what is shown, not about validation.
export const PUBLISHED_DIRECTORY: DirectoryListing[] = publishedOnly(
  directoryData.listings as DirectoryListing[],
);
