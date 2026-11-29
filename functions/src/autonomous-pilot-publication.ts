import type { Request, Response } from "express";
import { Timestamp } from "firebase-admin/firestore";
import { db } from "./firestore";
import { claimAutonomousPilotTopic } from "./topic-ledger";

const PILOT_ID = process.env.AUTONOMOUS_PILOT_SOURCE_ID || "";
const MAX_PROMOTIONS = 40;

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
    const priorPromotions = await pilot.collection("promotionAttempts").count().get();
    if (priorPromotions.data().count >= MAX_PROMOTIONS) {
      response.status(200).json({ ok: true, data: { status: "COMPLETE", reason: "PROMOTION_CAP_REACHED" } });
      return;
    }
    const dossiers = await pilot.collection("dossiers").orderBy("createdAt", "asc").limit(MAX_PROMOTIONS).get();
    for (const dossier of dossiers.docs) {
      const attempt = pilot.collection("promotionAttempts").doc(dossier.id);
      if ((await attempt.get()).exists) continue;
      const data = dossier.data();
      const now = Timestamp.now();
      if (!isEligibleDossier(data)) {
        await attempt.create({ dossierId: dossier.id, state: "REJECTED", reason: "PILOT_DOSSIER_PROVENANCE_INVALID", createdAt: now });
        continue;
      }
      if (excluded(data.title)) {
        await attempt.create({ dossierId: dossier.id, title: data.title, state: "EXCLUDED", reason: "BERLIN_HELD_FROM_AUTONOMOUS_PUBLICATION", createdAt: now });
        continue;
      }
      const task = await claimAutonomousPilotTopic({ title: data.title, pilotId, dossierId: dossier.id });
      await attempt.create({
        dossierId: dossier.id,
        title: data.title,
        sourceCount: data.sources.length,
        evidenceSegmentCount: data.evidenceSegments.length,
        state: task ? "ENQUEUED" : "DUPLICATE_EXCLUDED",
        topicId: task?.topicId ?? null,
        jobId: task?.jobId ?? null,
        pipeline: "existing-governed-generation",
        createdAt: now
      });
      response.status(200).json({ ok: true, data: { status: task ? "ENQUEUED" : "DUPLICATE_EXCLUDED", dossierId: dossier.id, topicId: task?.topicId ?? null } });
      return;
    }
    response.status(200).json({ ok: true, data: { status: "COMPLETE", reason: "NO_REMAINING_DOSSIERS" } });
  } catch (error) {
    console.error(JSON.stringify({ severity: "ERROR", component: "autonomous_pilot_publication", message: error instanceof Error ? error.message : String(error) }));
    response.status(500).json({ ok: false, error: { code: "PILOT_PROMOTION_FAILED", message: "Autonomous pilot promotion failed closed." } });
  }
}
