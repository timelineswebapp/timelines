import type { Request, Response } from "express";
import { Timestamp } from "firebase-admin/firestore";
import { db } from "./firestore";
import { claimAutonomousPilotTopic } from "./topic-ledger";
import { assessResearchSourcePreflight } from "./source-authority";
import { researchTopic } from "./vertex";

const PILOT_ID = process.env.AUTONOMOUS_PILOT_SOURCE_ID || "";
const MAX_PROMOTIONS = 40;
const MAX_PREFLIGHTS = 100;
// Intake is deliberately bounded, but it must not turn a 30-minute scheduler
// cadence into a one-topic-per-run bottleneck. Each candidate still goes
// through the complete downstream evidence, editorial, quality, Governance,
// duplicate, and publication controls.
const MAX_PREFLIGHTS_PER_DISPATCH = 6;
const TRUSTED_SEED_TOPICS = [
  "The Apollo 8 Mission",
  "The Apollo 12 Mission",
  "The Apollo 13 Mission",
  "The Apollo 15 Mission",
  "The Apollo 17 Mission",
  "The Mercury-Redstone 3 Flight",
  "The Gemini 4 Mission",
  "The Hubble Space Telescope Servicing Missions",
  "The Cassini-Huygens Mission",
  "The James Webb Space Telescope: From Proposal to First Images",
  "The International Space Station Assembly",
  "The Voyager 1 and Voyager 2 Missions",
  "The Mariner 4 Mission",
  "The Mariner 9 Mission",
  "The Viking 1 Mission",
  "The Viking 2 Mission",
  "The Pioneer 10 Mission",
  "The Pioneer 11 Mission",
  "The Galileo Mission to Jupiter",
  "The NEAR Shoemaker Mission",
  "The Stardust Mission",
  "The Deep Impact Mission",
  "The MESSENGER Mission to Mercury",
  "The Dawn Mission",
  "The InSight Mars Mission",
  "The Curiosity Mars Rover Mission",
  "The Perseverance Mars Rover Mission",
  "The OSIRIS-REx Mission",
  "The Artemis I Mission",
  "The Space Shuttle STS-1 Mission",
  "The Large Hadron Collider: Construction, First Collisions, and the Higgs Boson Discovery",
  "The Human Genome Project",
  "The Kyoto Protocol and the Paris Agreement",
  "The Mars Pathfinder Mission"
] as const;

function requireScheduler(request: Request, response: Response): boolean {
  if (!request.header("x-cloudscheduler") && !request.header("x-cloud-scheduler") && process.env.FUNCTIONS_EMULATOR !== "true") {
    response.status(403).json({ ok: false, error: { code: "FORBIDDEN", message: "Cloud Scheduler delivery required." } });
    return false;
  }
  return true;
}

function configuredPilotId(): string {
  if (!/^[a-z0-9][a-z0-9-]{2,62}$/u.test(PILOT_ID)) throw new Error("AUTONOMOUS_PILOT_SOURCE_ID must identify one explicit completed pilot.");
  if (process.env.AUTONOMOUS_PILOT_PUBLICATION_ENABLED !== "true") throw new Error("AUTONOMOUS_PILOT_PUBLICATION_ENABLED is not enabled.");
  return PILOT_ID;
}

function excluded(title: string): boolean {
  return /\bberlin\b/iu.test(title);
}

/** Scheduler-only dispatcher. It can enqueue one existing pilot dossier per run;
 * all research, quality, Governance and publication gates remain downstream. */
export async function dispatchAutonomousPilotPublication(request: Request, response: Response) {
  if (!requireScheduler(request, response)) return;
  try {
    const pilotId = configuredPilotId();
    const pilot = db.collection("nonPublicFactoryPilots").doc(pilotId);
    const pilotSnapshot = await pilot.get();
    if (!pilotSnapshot.exists || pilotSnapshot.data()?.status !== "COMPLETE") throw new Error("Pilot is not complete.");
    // Pilot dossiers were intentionally broad cost-measurement artifacts. They
    // remain immutable research evidence, but are retired from publication
    // consideration after the authority gate demonstrated inadequate sources.
    const dossiers = await pilot.collection("dossiers").orderBy("createdAt", "asc").limit(MAX_PROMOTIONS).get();
    for (const dossier of dossiers.docs) {
      const attempt = pilot.collection("promotionAttempts").doc(dossier.id);
      if ((await attempt.get()).exists) continue;
      await attempt.create({ dossierId: dossier.id, title: String(dossier.data().title || ""), state: "RETIRED", reason: "BROAD_COST_MEASUREMENT_DOSSIER_NOT_PUBLICATION_CANDIDATE", createdAt: Timestamp.now() });
    }
    const preflightCount = await pilot.collection("sourcePreflights").count().get();
    if (preflightCount.data().count >= MAX_PREFLIGHTS) {
      response.status(200).json({ ok: true, data: { status: "COMPLETE", reason: "PREFLIGHT_CAP_REACHED" } });
      return;
    }
    const enqueueCandidate = async (cardId: string, rawTitle: string, origin: "trusted_seed" | "pilot_discovery") => {
      const preflight = pilot.collection("sourcePreflights").doc(cardId);
      if ((await preflight.get()).exists) return null;
      const title = rawTitle.trim();
      const now = Timestamp.now();
      if (title.length < 3 || excluded(title)) {
        await preflight.create({ cardId, title, origin, state: "EXCLUDED", reason: "BERLIN_OR_INVALID_CANDIDATE", createdAt: now });
        return { status: "EXCLUDED" as const, cardId };
      }
      let research: import("./vertex").ResearchResult;
      try {
        research = await researchTopic(title);
      } catch (error) {
        await preflight.create({
          cardId,
          title,
          origin,
          state: "DEFERRED",
          reason: "GROUNDING_INSUFFICIENT_DURABLE_SOURCES",
          error: error instanceof Error ? error.message : String(error),
          createdAt: now
        });
        return { status: "DEFERRED" as const, cardId };
      }
      const assessment = assessResearchSourcePreflight(research.sources);
      if (!assessment.admitted) {
        await preflight.create({ cardId, title, origin, state: "DEFERRED", reason: "INSUFFICIENT_INDEPENDENT_STRONG_SOURCES", assessment, execution: research.execution, createdAt: now });
        return { status: "DEFERRED" as const, cardId };
      }
      const task = await claimAutonomousPilotTopic({ title, pilotId, dossierId: cardId });
      await preflight.create({ cardId, title, origin, state: task ? "ENQUEUED" : "DUPLICATE_EXCLUDED", assessment, execution: research.execution, topicId: task?.topicId ?? null, jobId: task?.jobId ?? null, createdAt: now });
      return { status: task ? "ENQUEUED" as const : "DUPLICATE_EXCLUDED" as const, cardId, topicId: task?.topicId ?? null };
    };
    const cards = await pilot.collection("discoveryCards").orderBy("createdAt", "asc").limit(MAX_PREFLIGHTS).get();
    // Prefer bounded subjects with known institutional record holders. This is
    // server-owned intake policy, not a publication bypass; every result still
    // crosses the same evidence, quality, source-authority, and Governance gates.
    const candidates = [
      ...TRUSTED_SEED_TOPICS.map((title, index) => ({ cardId: `trusted-seed-v3-${index + 1}`, title, origin: "trusted_seed" as const })),
      ...cards.docs.map((card) => ({ cardId: card.id, title: String(card.data().title || ""), origin: "pilot_discovery" as const }))
    ];
    const processed: Array<{ status: "EXCLUDED" | "DEFERRED" | "ENQUEUED" | "DUPLICATE_EXCLUDED"; cardId: string; topicId?: string | null }> = [];
    for (let index = 0; index < candidates.length && processed.length < MAX_PREFLIGHTS_PER_DISPATCH; index += MAX_PREFLIGHTS_PER_DISPATCH) {
      const chunk = candidates.slice(index, index + (MAX_PREFLIGHTS_PER_DISPATCH - processed.length));
      const results = await Promise.all(chunk.map((candidate) => enqueueCandidate(candidate.cardId, candidate.title, candidate.origin)));
      processed.push(...results.filter((result): result is NonNullable<typeof result> => result !== null));
    }
    if (processed.length > 0) {
      response.status(200).json({
        ok: true,
        data: {
          status: "DISPATCHED",
          processed: processed.length,
          enqueued: processed.filter((item) => item.status === "ENQUEUED").length,
          deferred: processed.filter((item) => item.status === "DEFERRED").length,
          excluded: processed.filter((item) => item.status === "EXCLUDED" || item.status === "DUPLICATE_EXCLUDED").length
        }
      });
      return;
    }
    response.status(200).json({ ok: true, data: { status: "COMPLETE", reason: "NO_REMAINING_SOURCE_PREFLIGHTS" } });
  } catch (error) {
    console.error(JSON.stringify({ severity: "ERROR", component: "autonomous_pilot_publication", message: error instanceof Error ? error.message : String(error) }));
    response.status(500).json({ ok: false, error: { code: "PILOT_PROMOTION_FAILED", message: "Autonomous pilot promotion failed closed." } });
  }
}
