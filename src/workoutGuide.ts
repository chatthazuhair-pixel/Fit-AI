export interface WorkoutExercisePlan {
  name: string;
  block: string;
  sets: string;
  duration_seconds: number;
  rest_seconds: number;
  rounds: number;
  total_seconds: number;
  instructions: string;
}

export interface GuidedStep {
  kind: "work" | "rest";
  exerciseIndex: number;
  block: string;
  name: string;
  instructions: string;
  sets: string;
  seconds: number;
  round: number;
  totalRounds: number;
}

export function buildGuidedSteps(exercises: WorkoutExercisePlan[]): GuidedStep[] {
  const steps: GuidedStep[] = [];
  let i = 0;

  while (i < exercises.length) {
    const first = exercises[i];
    const blockName = first.block || "Workout";

    if (first.rounds <= 1) {
      const dur = Math.max(5, Math.round(first.duration_seconds || 30));
      steps.push({
        kind: "work",
        exerciseIndex: i,
        block: blockName,
        name: first.name,
        instructions:
          first.instructions || "Move slowly and stay within a comfortable range.",
        sets: first.sets,
        seconds: dur,
        round: 1,
        totalRounds: 1,
      });
      if (first.rest_seconds > 0) {
        const nextName =
          i + 1 < exercises.length ? exercises[i + 1].name : "Finish";
        steps.push({
          kind: "rest",
          exerciseIndex: i,
          block: "Recovery",
          name: "Recovery breath",
          instructions: `Pause and catch your breath. Up next: ${nextName}.`,
          sets: `${first.rest_seconds} sec recovery`,
          seconds: Math.round(first.rest_seconds),
          round: 1,
          totalRounds: 1,
        });
      }
      i += 1;
      continue;
    }

    // Group contiguous multi-round exercises belonging to the same training block
    const groupStart = i;
    while (
      i < exercises.length &&
      exercises[i].block === blockName &&
      exercises[i].rounds > 1
    ) {
      i += 1;
    }
    const groupEnd = i;
    const totalRounds = Math.max(
      1,
      ...exercises.slice(groupStart, groupEnd).map((ex) => ex.rounds)
    );
    const afterBlockName =
      groupEnd < exercises.length ? exercises[groupEnd].name : "Session complete";

    for (let round = 1; round <= totalRounds; round++) {
      for (let idx = groupStart; idx < groupEnd; idx++) {
        const ex = exercises[idx];
        if (round > ex.rounds) continue;
        const dur = Math.max(5, Math.round(ex.duration_seconds || 30));
        steps.push({
          kind: "work",
          exerciseIndex: idx,
          block: blockName,
          name: ex.name,
          instructions:
            ex.instructions || "Move slowly and stay within a comfortable range.",
          sets: ex.sets,
          seconds: dur,
          round,
          totalRounds: ex.rounds,
        });
        if (ex.rest_seconds > 0) {
          const nextName =
            idx + 1 < groupEnd
              ? exercises[idx + 1].name
              : round < totalRounds
                ? `${exercises[groupStart].name} (Round ${round + 1})`
                : afterBlockName;
          steps.push({
            kind: "rest",
            exerciseIndex: idx,
            block: "Recovery",
            name: "Recovery breath",
            instructions: `Catch your breath and prepare cleanly. Up next: ${nextName}.`,
            sets: `${ex.rest_seconds} sec recovery`,
            seconds: Math.round(ex.rest_seconds),
            round,
            totalRounds: ex.rounds,
          });
        }
      }
    }
  }

  return steps;
}

export function guidedTotalSeconds(steps: GuidedStep[]): number {
  return steps.reduce((acc, s) => acc + s.seconds, 0);
}

export function formatMinutesSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.round(totalSeconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}
