export type TrainingMethod = "circuit" | "strength" | "hiit" | "mobility" | "emom";
export type FitnessLevel = "beginner" | "intermediate" | "advanced";

export const MET_BY_METHOD_LEVEL: Record<TrainingMethod, Record<FitnessLevel, number>> = {
  mobility: { beginner: 2.5, intermediate: 2.8, advanced: 3.2 },
  strength: { beginner: 3.8, intermediate: 4.8, advanced: 5.5 },
  circuit: { beginner: 4.5, intermediate: 5.5, advanced: 6.2 },
  emom: { beginner: 5.0, intermediate: 6.0, advanced: 6.8 },
  hiit: { beginner: 6.0, intermediate: 7.5, advanced: 8.5 },
};

export const TRAINING_METHOD_LABELS: Record<TrainingMethod, string> = {
  circuit: "Timed Circuit",
  strength: "Strength & Resistance",
  hiit: "HIIT Conditioning",
  mobility: "Mobility & Core",
  emom: "EMOM Rhythm",
};

export function normalizeMethod(raw: unknown): TrainingMethod {
  const v = String(raw ?? "circuit");
  if (v === "strength" || v === "hiit" || v === "mobility" || v === "emom") {
    return v;
  }
  return "circuit";
}

export function normalizeLevel(raw: unknown): FitnessLevel {
  const v = String(raw ?? "beginner");
  if (v === "intermediate" || v === "advanced") {
    return v;
  }
  return "beginner";
}

export function estimateWorkoutBurn(
  method: unknown,
  level: unknown,
  minutes: number,
  ageGroup?: "teen" | "adult" | null
): number {
  const safeMethod = normalizeMethod(method);
  const safeLevel = normalizeLevel(level);
  const safeMinutes = Math.max(5, Math.min(45, Math.round(Number(minutes) || 10)));
  const refWeightKg = ageGroup === "adult" ? 70 : 55;
  const met = MET_BY_METHOD_LEVEL[safeMethod][safeLevel];
  const raw = Math.round(met * refWeightKg * (safeMinutes / 60));
  return Math.max(1, Math.min(2000, raw));
}
