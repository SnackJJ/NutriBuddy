// Local evidence registry reads (ticket D6): sources / source_sections /
// source_chunks on PGlite.
//
// The corpus is user-independent, so these reads are not subject-bound: they run
// as `authenticated` (RLS limits them to active documents, exactly as the cloud
// policies do) and never as the superuser, which would make a superseded section
// look citable.
//
// Three ports mirror `src/evidence/registry.ts` one for one, so the citation
// gate, the pinned region and (in D7) retrieval can be wired to the local
// database without changing their logic:
//
//   * `createLocalCitationRegistry`   — the gate's "what does the registry say
//     about these section ids" read;
//   * `loadLocalPinnedEvidence`       — active source versions + pinned sections
//     assembled by `assemblePinnedEvidence` (same budget, same ordering);
//   * `createLocalEvidenceTextSource` — retrieved sections/chunks for the model
//     context block.
//
// Failure messages keep the cloud wording (`… read failed: …`), because the
// route's error handling and the tests are written against it.

import type { PGlite } from "@electric-sql/pglite";
import type {
  CitationRegistry,
  CitationRegistryEntry,
} from "../../harness/citationGate";
import {
  assemblePinnedEvidence,
  type EvidenceSection,
} from "../../evidence/pinnedSet";
import {
  corpusVersionFrom,
  type CitationUiEntry,
  type LoadedEvidence,
} from "../../evidence/registry";
import type {
  EvidenceTextSource,
  RetrievedChunk,
  RetrievedSection,
} from "../../evidence/retrievalContext";
import { withRole } from "../db/roles";
import { errorMessage } from "./errors";

/** Corpus reads are user-independent; authenticated is still the right role. */
async function readAs<T>(
  db: PGlite,
  sql: string,
  params: readonly unknown[] = [],
): Promise<T[]> {
  const result = await withRole(db, "authenticated", () =>
    db.query<T>(sql, [...params]),
  );
  return result.rows;
}

// ── citation registry ─────────────────────────────────────────────────────

interface RegistryRow {
  readonly id: string;
  readonly slug: string;
  readonly doc_version: string;
  readonly status: string;
}

const REGISTRY_SQL = `
  select ss.id, s.slug, s.doc_version, s.status
    from public.source_sections ss
    join public.sources s on s.id = ss.source_id
   where ss.id = any($1::text[])
`;

function isCitableStatus(
  status: string,
): status is CitationRegistryEntry["status"] {
  return (
    status === "active" || status === "superseded" || status === "archived"
  );
}

export function createLocalCitationRegistry(db: PGlite): CitationRegistry {
  return {
    async entries(sectionIds) {
      if (sectionIds.length === 0) return [];
      try {
        const rows = await readAs<RegistryRow>(db, REGISTRY_SQL, [
          [...sectionIds],
        ]);
        return rows.flatMap((row) => {
          const status = String(row.status);
          if (!isCitableStatus(status)) return [];
          return [
            {
              sectionId: row.id,
              sourceId: row.slug,
              docVersion: row.doc_version,
              status,
            } satisfies CitationRegistryEntry,
          ];
        });
      } catch (error) {
        throw new Error(
          `citation registry read failed: ${errorMessage(error)}`,
        );
      }
    },
  };
}

// ── pinned evidence ───────────────────────────────────────────────────────

interface ActiveSourceRow {
  readonly id: string;
  readonly content_hash: string;
}

interface PinnedRow {
  readonly id: string;
  readonly source_id: string;
  readonly section_path: string;
  readonly heading: string | null;
  readonly ordinal: unknown;
  readonly text: string;
  readonly anchor: string | null;
  readonly slug: string;
  readonly doc_version: string;
  readonly status: string;
  readonly url: string;
}

const ACTIVE_SOURCES_SQL = `
  select id, content_hash from public.sources where status = 'active'
`;

const PINNED_SECTIONS_SQL = `
  select ss.id, ss.source_id, ss.section_path, ss.heading, ss.ordinal,
         ss.text, ss.anchor,
         s.slug, s.doc_version, s.status, s.url
    from public.source_sections ss
    join public.sources s on s.id = ss.source_id
   where ss.pinned = true
`;

/**
 * The pinned set the local host puts in context, or nothing.
 *
 * Assembled with the same helpers as the cloud loader, so the budget ceilings and
 * the byte-stable ordering cannot differ between the two surfaces.
 */
export async function loadLocalPinnedEvidence(
  db: PGlite,
): Promise<LoadedEvidence> {
  let sourceRows: ActiveSourceRow[];
  try {
    sourceRows = await readAs<ActiveSourceRow>(db, ACTIVE_SOURCES_SQL);
  } catch (error) {
    throw new Error(`sources read failed: ${errorMessage(error)}`);
  }

  let pinnedRows: PinnedRow[];
  try {
    pinnedRows = await readAs<PinnedRow>(db, PINNED_SECTIONS_SQL);
  } catch (error) {
    throw new Error(`pinned sections read failed: ${errorMessage(error)}`);
  }

  const sources = sourceRows.map((row) => ({
    id: String(row.id),
    contentHash: String(row.content_hash),
  }));

  // RLS already hides non-active documents; the status check is the same
  // belt-and-braces filter the cloud loader applies after the embedded join.
  const visible = pinnedRows.filter((row) => String(row.status) === "active");

  const sections: EvidenceSection[] = visible.map((row) => ({
    id: String(row.id),
    sourceId: String(row.slug),
    docVersion: String(row.doc_version),
    sectionPath: String(row.section_path),
    heading: row.heading === null ? null : String(row.heading),
    ordinal: Number(row.ordinal),
    text: String(row.text),
    anchor: row.anchor === null ? undefined : String(row.anchor),
  }));

  const index: CitationUiEntry[] = visible.map((row, i) => {
    const section = sections[i];
    const documentUrl = String(row.url);
    return {
      sectionId: section.id,
      sourceId: section.sourceId,
      docVersion: section.docVersion,
      heading: section.heading ?? section.sectionPath,
      url: section.anchor ? `${documentUrl}#${section.anchor}` : documentUrl,
    };
  });

  return {
    evidence: assemblePinnedEvidence(sections, corpusVersionFrom(sources)),
    registry: createLocalCitationRegistry(db),
    index,
  };
}

// ── retrieved text ────────────────────────────────────────────────────────

interface SectionTextRow {
  readonly id: string;
  readonly section_path: string;
  readonly anchor: string | null;
  readonly text: string;
  readonly slug: string;
  readonly doc_version: string;
  readonly status: string;
}

interface ChunkTextRow {
  readonly id: string;
  readonly section_id: string;
  readonly heading_text: string;
  readonly text: string;
}

const SECTION_TEXT_SQL = `
  select ss.id, ss.section_path, ss.anchor, ss.text,
         s.slug, s.doc_version, s.status
    from public.source_sections ss
    join public.sources s on s.id = ss.source_id
   where ss.id = any($1::text[])
`;

const CHUNK_TEXT_SQL = `
  select id, section_id, heading_text, text
    from public.source_chunks
   where id = any($1::text[])
`;

export function createLocalEvidenceTextSource(db: PGlite): EvidenceTextSource {
  return {
    async loadSections(sectionIds) {
      if (sectionIds.length === 0) return [];
      try {
        const rows = await readAs<SectionTextRow>(db, SECTION_TEXT_SQL, [
          [...sectionIds],
        ]);
        return rows
          .filter((row) => String(row.status) === "active")
          .map(
            (row): RetrievedSection => ({
              id: String(row.id),
              sourceId: String(row.slug),
              docVersion: String(row.doc_version),
              sectionPath: String(row.section_path),
              anchor: row.anchor,
              text: String(row.text),
            }),
          );
      } catch (error) {
        throw new Error(
          `retrieved sections read failed: ${errorMessage(error)}`,
        );
      }
    },

    async loadChunks(chunkIds) {
      if (chunkIds.length === 0) return [];
      try {
        const rows = await readAs<ChunkTextRow>(db, CHUNK_TEXT_SQL, [
          [...chunkIds],
        ]);
        return rows.map(
          (row): RetrievedChunk => ({
            id: String(row.id),
            sectionId: String(row.section_id),
            headingText: String(row.heading_text),
            text: String(row.text),
          }),
        );
      } catch (error) {
        throw new Error(`retrieved chunks read failed: ${errorMessage(error)}`);
      }
    },
  };
}
