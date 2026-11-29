import type { Request, Response } from "express";
import { Timestamp } from "firebase-admin/firestore";
import { db } from "./firestore";
import { claimAutonomousPilotTopic } from "./topic-ledger";
import { assessResearchSourcePreflight } from "./source-authority";
import { researchTopic } from "./vertex";

const PILOT_ID = process.env.AUTONOMOUS_PILOT_SOURCE_ID || "";
const MAX_PROMOTIONS = 40;
const MAX_PREFLIGHTS = 100;
const TRUSTED_SEED_TOPICS = [
  "The Apollo 8 Mission",
  "The Hubble Space Telescope Servicing Missions",
  "The Cassini-Huygens Mission",
  "The James Webb Space Telescope: From Proposal to First Images",
  "The International Space Station Assembly",
  "The Voyager 1 and Voyager 2 Missions",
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
    // Prefer bounded subjects with known institutional record holders. This is
    // server-owned intake policy, not a publication bypass; every result still
    // crosses the same evidence, quality, source-authority, and Governance gates.
    for (const [index, title] of TRUSTED_SEED_TOPICS.entries()) {
      const result = await enqueueCandidate(`trusted-seed-v2-${index + 1}`, title, "trusted_seed");
      if (result) {
        response.status(200).json({ ok: true, data: result });
        return;
      }
    }
    const cards = await pilot.collection("discoveryCards").orderBy("createdAt", "asc").limit(MAX_PREFLIGHTS).get();
    for (const card of cards.docs) {
      const result = await enqueueCandidate(card.id, String(card.data().title || ""), "pilot_discovery");
      if (result) {
        response.status(200).json({ ok: true, data: result });
        return;
      }
    }
    response.status(200).json({ ok: true, data: { status: "COMPLETE", reason: "NO_REMAINING_SOURCE_PREFLIGHTS" } });
  } catch (error) {
    console.error(JSON.stringify({ severity: "ERROR", component: "autonomous_pilot_publication", message: error instanceof Error ? error.message : String(error) }));
    response.status(500).json({ ok: false, error: { code: "PILOT_PROMOTION_FAILED", message: "Autonomous pilot promotion failed closed." } });
  }
}
