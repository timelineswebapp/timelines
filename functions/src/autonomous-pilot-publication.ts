import type { Request, Response } from "express";
import { Timestamp } from "firebase-admin/firestore";
import { db } from "./firestore";
import { claimAutonomousPilotTopic } from "./topic-ledger";
import { assessResearchSourcePreflight } from "./source-authority";
import { researchTopic } from "./vertex";

const PILOT_ID = process.env.AUTONOMOUS_PILOT_SOURCE_ID || "";
const MAX_PROMOTIONS = 40;
const MAX_PREFLIGHTS = 100;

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

function isEligibleDossier(value: FirebaseFirestore.DocumentData): value is { title: string; sources: unknown[]; evidenceSegments: unknown[]; nonPublic: true; governanceSubmission: false; publication: false; automaticPublicRelease: false } {
  return typeof value.title === "string"
    && value.title.trim().length >= 3
    && Array.isArray(value.sources) && value.sources.length >= 2
    && Array.isArray(value.evidenceSegments) && value.evidenceSegments.length >= 2
    && value.nonPublic === true
    && value.governanceSubmission === false
    && value.publication === false
    && value.automaticPublicRelease === false;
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
    const cards = await pilot.collection("discoveryCards").orderBy("createdAt", "asc").limit(MAX_PREFLIGHTS).get();
    for (const card of cards.docs) {
      const preflight = pilot.collection("sourcePreflights").doc(card.id);
      if ((await preflight.get()).exists) continue;
      const title = String(card.data().title || "").trim();
      const now = Timestamp.now();
      if (title.length < 3 || excluded(title)) {
        await preflight.create({ cardId: card.id, title, state: "EXCLUDED", reason: "BERLIN_OR_INVALID_CANDIDATE", createdAt: now });
        continue;
      }
      const research = await researchTopic(title);
      const assessment = assessResearchSourcePreflight(research.sources);
      if (!assessment.admitted) {
        await preflight.create({ cardId: card.id, title, state: "DEFERRED", reason: "INSUFFICIENT_INDEPENDENT_STRONG_SOURCES", assessment, execution: research.execution, createdAt: now });
        response.status(200).json({ ok: true, data: { status: "DEFERRED", cardId: card.id } });
        return;
      }
      const task = await claimAutonomousPilotTopic({ title, pilotId, dossierId: card.id });
      await preflight.create({ cardId: card.id, title, state: task ? "ENQUEUED" : "DUPLICATE_EXCLUDED", assessment, execution: research.execution, topicId: task?.topicId ?? null, jobId: task?.jobId ?? null, createdAt: now });
      response.status(200).json({ ok: true, data: { status: task ? "ENQUEUED" : "DUPLICATE_EXCLUDED", cardId: card.id, topicId: task?.topicId ?? null } });
      return;
    }
    response.status(200).json({ ok: true, data: { status: "COMPLETE", reason: "NO_REMAINING_SOURCE_PREFLIGHTS" } });
  } catch (error) {
    console.error(JSON.stringify({ severity: "ERROR", component: "autonomous_pilot_publication", message: error instanceof Error ? error.message : String(error) }));
    response.status(500).json({ ok: false, error: { code: "PILOT_PROMOTION_FAILED", message: "Autonomous pilot promotion failed closed." } });
  }
}
