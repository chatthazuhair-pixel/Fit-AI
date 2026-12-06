import express, { type Request, type Response } from "express";
import path from "node:path";
import { GoogleGenAI } from "@google/genai";
import {
  FOOD_BY_ID,
  FOOD_CATALOG,
  QUICK_FOODS,
  foodPortions,
  resolveFood,
} from "./src/foodCatalog.js";
import {
  cleanupOldData,
  daysAgoIso,
  store,
  todayIso,
} from "./src/store.js";
import { generatePdfReport } from "./src/pdfExport.js";
import {
  estimateWorkoutBurn,
  normalizeLevel,
  normalizeMethod,
  type FitnessLevel,
  type TrainingMethod,
} from "./src/workoutMetrics.js";

const KEY = process.env.GEMINI_API_KEY || "";
const MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const USER_LIMIT = Number(process.env.USER_DAILY_LIMIT) || 10;
const GLOBAL_LIMIT = Number(process.env.GLOBAL_DAILY_LIMIT) || 200;
const RETENTION_DAYS = Number(process.env.RETENTION_DAYS) || 60;
const GEMINI_TIMEOUT_MS = Number(process.env.GEMINI_TIMEOUT_MS) || 15000;
const PORT = 3000;

cleanupOldData(RETENTION_DAYS);

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));
app.use((_req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sanitizeInput(raw: unknown, maxLen: number): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function uidOk(rawUid: string | string[] | undefined): string {
  const uid = Array.isArray(rawUid) ? rawUid[0] : rawUid;
  if (!uid || !/^[A-Za-z0-9_-]{8,128}$/.test(uid)) {
    throw new HttpError(400, "Bad user id");
  }
  return uid;
}

function assertAiQuota(uid: string): void {
  const today = todayIso();
  const { mine, total } = store.getAiUsageToday(uid, today);
  if (mine >= USER_LIMIT) {
    throw new HttpError(429, `Daily limit reached (${USER_LIMIT} AI requests). Try again tomorrow.`);
  }
  if (total >= GLOBAL_LIMIT) {
    throw new HttpError(429, "The app has reached its free AI quota for today.");
  }
}

function recordAiUsage(uid: string): void {
  store.incrementAiUsage(uid, todayIso());
}

async function callGemini(prompt: string, system: string, jsonMode = false): Promise<string> {
  if (!KEY) {
    throw new HttpError(503, "GEMINI_API_KEY is not set on the server.");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ai = new GoogleGenAI({
      apiKey: KEY,
      httpOptions: { headers: { "User-Agent": "aistudio-build" } },
    });
    const requestPromise = ai.models.generateContent({
      model: MODEL,
      contents: prompt,
      config: {
        systemInstruction: system,
        maxOutputTokens: 2048,
        ...(jsonMode ? { responseMimeType: "application/json" } : {}),
      },
    });
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(504, "The AI service timed out. Please try again.")), GEMINI_TIMEOUT_MS);
    });
    const response = await Promise.race([requestPromise, timeoutPromise]);
    const text = (response.text ?? "").trim();
    if (!text) {
      throw new HttpError(502, "The AI service returned an empty response. Please try again.");
    }
    return text;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    const status = typeof (err as { status?: unknown })?.status === "number"
      ? (err as { status: number }).status
      : undefined;
    console.error("Gemini request failed:", status ?? "error", msg.slice(0, 180));
    if (status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
      throw new HttpError(
        429,
        "The AI coach is temporarily busy or has reached its API quota. Please try again shortly."
      );
    }
    if (status === 401 || status === 403 || /API_KEY|PERMISSION_DENIED/i.test(msg)) {
      throw new HttpError(503, "The AI service configuration needs attention on the server.");
    }
    throw new HttpError(502, "The AI service is unavailable right now.");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function fallbackParse(text: string): Array<{ name: string; grams: number }> {
  const items: Array<{ name: string; grams: number }> = [];
  const parts = (text || "").toLowerCase().split(/[,;\n]|\band\b/);
  const factors: Record<string, number> = {
    g: 1,
    gram: 1,
    grams: 1,
    kg: 1000,
    oz: 28.3495,
    ounce: 28.3495,
    ounces: 28.3495,
    lb: 453.592,
    lbs: 453.592,
    pound: 453.592,
    pounds: 453.592,
  };

  for (const part of parts) {
    const match = part.match(
      /^\s*(\d+(?:\.\d+)?)\s*(?:(kg|g|grams?|oz|ounces?|lbs?|pounds?)(?=\s|$)\s*)?(?:of\s+)?(.+?)\s*$/
    );
    if (!match) continue;
    const quantity = Number(match[1]);
    if (!Number.isFinite(quantity) || quantity <= 0) continue;
    const unit = match[2];
    const name = match[3].replace(/[ .]+$/, "").replace(/^[ .]+/, "");
    const foodId = resolveFood(name);
    if (!foodId) continue;
    const grams = unit ? quantity * factors[unit] : quantity * FOOD_BY_ID[foodId].serving_g;
    if (Number.isFinite(grams) && grams > 0 && grams <= 2000) {
      items.push({ name: foodId, grams });
    }
  }
  return items;
}

function saveFoodEntry(
  uid: string,
  foodId: string,
  grams: number,
  mealType = "Snack",
  portionLabel = "Standard serving"
) {
  const food = FOOD_BY_ID[foodId];
  const ratio = grams / 100.0;
  const kcal = food.kcal_per_100g * ratio;
  const protein = food.protein_per_100g * ratio;
  const carbs = food.carbs_per_100g * ratio;
  const fat = food.fat_per_100g * ratio;

  store.addFood({
    uid,
    day: todayIso(),
    name: food.name,
    grams,
    kcal,
    protein,
    carbs,
    fat,
    meal_type: mealType,
    portion: portionLabel,
  });

  return {
    id: foodId,
    name: food.name,
    grams: Math.round(grams * 10) / 10,
    kcal: Math.round(kcal * 10) / 10,
    protein: Math.round(protein * 10) / 10,
    carbs: Math.round(carbs * 10) / 10,
    fat: Math.round(fat * 10) / 10,
    meal_type: mealType,
    portion: portionLabel,
  };
}

function getDashboardData(uid: string) {
  const meals = store.getFoodsForDay(uid, todayIso()).map((r) => ({
    id: r.id,
    name: r.name,
    grams: r.grams,
    kcal: r.kcal,
    protein: r.protein,
    carbs: r.carbs,
    fat: r.fat,
    meal_type: r.meal_type,
    portion: r.portion,
  }));
  const since = daysAgoIso(6);
  const week = store.getWeeklyKcal(uid, since);
  const workoutsThisWeek = store.countWorkoutsSince(uid, since);
  const sumField = (key: "kcal" | "protein" | "carbs" | "fat") =>
    Math.round(meals.reduce((acc, m) => acc + m[key], 0));

  return {
    meals,
    totals: {
      kcal: sumField("kcal"),
      protein: sumField("protein"),
      carbs: sumField("carbs"),
      fat: sumField("fat"),
    },
    week,
    workouts_this_week: workoutsThisWeek,
  };
}

const WORKOUT_LIBRARY: Record<FitnessLevel, Array<[string, string]>> = {
  beginner: [
    ["Comfortable march in place", "March gently at a pace where you can speak comfortably."],
    ["Chair sit-to-stands", "Use a stable chair. Stand and sit with control, or make the movement smaller."],
    ["Wall push-ups", "Keep your body aligned and use a comfortable range of motion."],
    ["Standing calf raises", "Hold a stable support if needed and rise gently onto your toes."],
    ["Bird-dog reach", "From hands and knees, extend opposite arm and leg only as far as comfortable."],
  ],
  intermediate: [
    ["March with relaxed arm swings", "Keep a steady, comfortable pace and let your arms move naturally."],
    ["Bodyweight squats", "Use a comfortable depth and keep each repetition controlled."],
    ["Incline push-ups", "Use a stable wall or counter and choose a comfortable angle."],
    ["Alternating step-backs", "Step one foot back at a time; use support and a shallow range if needed."],
    ["Bird-dog reach", "Move slowly from hands and knees, keeping your balance and breathing normally."],
  ],
  advanced: [
    ["March with alternating knee lifts", "Keep the pace controlled and lift each knee only as high as feels comfortable."],
    ["Bodyweight squats with a pause", "Pause briefly at a comfortable depth; keep each movement smooth."],
    ["Incline push-ups", "Choose a stable surface and maintain a controlled range of motion."],
    ["Alternating reverse lunges", "Use a comfortable step and hold support if balance is uncertain."],
    ["Bird-dog reach", "Move slowly and focus on steady balance and breathing."],
  ],
};

const HIIT_LIBRARY: Record<FitnessLevel, Array<[string, string]>> = {
  beginner: [
    ["Brisk march with punches", "Pump your arms briskly while marching in place at a steady rhythm."],
    ["Low-impact step jacks", "Step one foot out at a time while raising your arms overhead."],
    ["Modified squat to reach", "Squat to a comfortable depth and reach overhead as you stand."],
    ["Standing knee drives", "Lift alternating knees smoothly toward waist height without rushing."],
    ["Shadow boxing jab-cross", "Keep knees soft and throw light, controlled punches forward."],
  ],
  intermediate: [
    ["High-knee march or light jog", "Lift knees briskly while keeping landings soft on the balls of your feet."],
    ["Jumping jacks or fast step jacks", "Maintain an even pace; drop to step jacks anytime to regulate effort."],
    ["Squat pulses to stand", "Lower into a comfortable squat, pulse once, and stand tall."],
    ["Mountain climbers (elevated or floor)", "Keep shoulders over wrists and drive knees smoothly."],
    ["Skater side steps", "Step laterally from side to side with a gentle knee bend."],
  ],
  advanced: [
    ["Brisk high knees", "Drive knees rhythmically with quick, quiet footfalls."],
    ["Athletic jumping jacks", "Full range overhead arms and light, springy landings."],
    ["Tempo bodyweight squats", "Smooth, continuous squats keeping chest tall and weight balanced."],
    ["Floor mountain climbers", "Maintain a steady plank torso while alternating knees quickly."],
    ["Lateral skater bounds", "Step or bound smoothly side to side with controlled balance."],
  ],
};

const MOBILITY_LIBRARY: Array<[string, string]> = [
  ["Cat-cow spinal flow", "Move slowly between arching and rounding your back in sync with your breath."],
  ["World's greatest stretch (gentle)", "Step forward into a comfortable lunge and rotate your chest open smoothly."],
  ["Thoracic open-book rotation", "Lie on your side or stand and gently rotate your upper back without straining."],
  ["Glute bridge hold & lower", "Press through your heels to lift hips smoothly, pause, and lower slowly."],
  ["Dead-bug core control", "Brace your core lightly while lowering opposite arm and leg with slow breathing."],
];

const EQUIPMENT_MOVEMENTS: Array<{
  keyword: RegExp;
  label: string;
  strength: [string, string];
  circuit: [string, string];
}> = [
  {
    keyword: /dumbbell/i,
    label: "Dumbbells",
    strength: ["Dumbbell goblet squats & overhead press", "Hold dumbbells securely at chest or shoulders; move with a slow 2-second lowering phase."],
    circuit: ["Dumbbell bent-over rows", "Hinge slightly at the hips with a flat back and draw the dumbbells toward your ribs."],
  },
  {
    keyword: /band|resistance/i,
    label: "Resistance bands",
    strength: ["Resistance band seated or standing rows", "Keep shoulders relaxed and squeeze your shoulder blades gently together."],
    circuit: ["Banded lateral walks & chest press", "Keep steady tension on the band with controlled steps."],
  },
  {
    keyword: /kettlebell/i,
    label: "Kettlebell",
    strength: ["Kettlebell hip-hinge deadlifts", "Keep a neutral spine, push hips back smoothly, and stand tall using glutes."],
    circuit: ["Kettlebell two-hand halos & goblet hold", "Circle the kettlebell smoothly around your head with braced core."],
  },
  {
    keyword: /pull[- ]?up|bar/i,
    label: "Pull-up bar",
    strength: ["Controlled negative pull-ups or active hangs", "Engage your shoulders away from your ears and lower smoothly with control."],
    circuit: ["Scapular hangs or hanging knee raises", "Hold the bar steadily and lift knees only to a comfortable height."],
  },
  {
    keyword: /mat|yoga/i,
    label: "Yoga mat",
    strength: ["Mat forearm plank with shoulder taps", "Keep hips level and breathe steadily on your mat."],
    circuit: ["Mat bird-dog & glute bridges", "Move smoothly on your mat with controlled breathing."],
  },
];

const WARMUP_ITEMS: Array<[string, string]> = [
  ["Easy walk or march", "Begin gently and gradually become more comfortable with the movement."],
  ["Shoulder rolls", "Make small, relaxed circles without forcing the range."],
  ["Side steps & arm swings", "Step gently from side to side, keeping the movement controlled."],
];

const COOLDOWN_ITEMS: Array<[string, string]> = [
  ["Slow walk and easy breathing", "Gradually slow down and let your breathing return to normal."],
  ["Gentle shoulder and calf stretches", "Stretch only to a comfortable sensation; do not bounce or force the stretch."],
];

const METHOD_META: Record<TrainingMethod, { label: string; description: string }> = {
  circuit: {
    label: "Timed Full-Body Circuit",
    description: "Balanced movement intervals with built-in recovery between exercises.",
  },
  strength: {
    label: "Strength & Resistance",
    description: "Controlled tempo repetitions and longer recovery to build muscular strength safely.",
  },
  hiit: {
    label: "HIIT & Cardio Conditioning",
    description: "Energetic conditioning intervals paired with steady recovery breaths.",
  },
  mobility: {
    label: "Mobility, Core & Recovery",
    description: "Low-impact joint mobility, posture work, and controlled core stability.",
  },
  emom: {
    label: "EMOM Rhythm Training",
    description: "Minute-by-minute structured pacing: steady movement followed by transition rest.",
  },
};

function splitDurations(totalSeconds: number, count: number): number[] {
  const base = Math.floor(totalSeconds / count);
  const remainder = totalSeconds % count;
  return Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
}

function buildExercisesForMethod(
  method: TrainingMethod,
  level: FitnessLevel,
  equipmentStr: string
): { moves: Array<[string, string]>; matchedEquipment: string[] } {
  const matched = EQUIPMENT_MOVEMENTS.filter((item) => item.keyword.test(equipmentStr));
  const matchedLabels = matched.map((m) => m.label);

  let base: Array<[string, string]>;
  if (method === "hiit") {
    base = [...HIIT_LIBRARY[level]];
  } else if (method === "mobility") {
    base = [...MOBILITY_LIBRARY];
  } else {
    base = [...WORKOUT_LIBRARY[level]];
  }

  if (method === "strength" || method === "circuit" || method === "emom") {
    matched.slice(0, 2).forEach((eq, idx) => {
      const pair = method === "strength" ? eq.strength : eq.circuit;
      if (idx + 1 < base.length) {
        base[idx + 1] = pair;
      }
    });
  }

  return { moves: base, matchedEquipment: matchedLabels };
}

const COACH_RULES =
  "You are FitAI, a warm, knowledgeable personal fitness and healthy-eating coach. Answer in under 150 words. " +
  "Address the user by their first/display name when provided, and tailor recommendations directly to their goal, " +
  "fitness level, available equipment, dietary preference, today's logged meals, and recent workouts. " +
  "Do not diagnose medical conditions, do not prescribe rigid calorie targets or crash diets, and never encourage " +
  "extreme restriction or training through pain. For medical issues, injuries, or if the user may be under 18 and " +
  "asks about losing weight, tell them to talk to a doctor or qualified professional.";

const TEEN_RULES =
  " The user is under 18 or their age is unknown: never discuss losing weight, calorie targets, or restrictive eating. " +
  "Focus on balanced meals, sleep, play, and general activity, and suggest talking to a parent, doctor, or school coach about body-weight concerns.";

function wrap(handler: (req: Request, res: Response) => unknown | Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      await handler(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.status).json({ detail: err.message });
        return;
      }
      console.error("Unhandled route error:", err);
      res.status(500).json({ detail: "Something went wrong on the server." });
    }
  };
}

app.post(
  "/api/profile",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const body = req.body ?? {};
    const ageGroup = body.age_group;
    if (ageGroup !== "teen" && ageGroup !== "adult") {
      throw new HttpError(422, "Age group must be 'teen' or 'adult'.");
    }
    const displayName = sanitizeInput(body.displayName, 60);
    store.saveProfile({
      uid,
      ...(displayName ? { displayName } : {}),
      age_group: ageGroup,
      goal: sanitizeInput(body.goal, 30),
      level: sanitizeInput(body.level, 20),
      equipment: sanitizeInput(body.equipment, 120),
      diet: sanitizeInput(body.diet, 80),
    });
    res.json({ ok: true });
  })
);

app.get(
  "/api/profile",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const profile = store.getProfile(uid);
    if (!profile) {
      res.json({});
      return;
    }
    const { displayName, goal, level, equipment, diet, age_group } = profile;
    res.json({ ...(displayName ? { displayName } : {}), goal, level, equipment, diet, age_group });
  })
);

app.get(
  "/api/foods",
  wrap((_req, res) => {
    res.json({
      source_note:
        "Generic reference estimates. Household portions and plate sizes are guides, not exact measurements.",
      foods: FOOD_CATALOG.map(({ aliases: _aliases, ...rest }) => ({
        ...rest,
        quick: QUICK_FOODS.has(rest.id),
        portions: foodPortions({ ...rest, aliases: [] }),
      })),
    });
  })
);

app.post(
  "/api/food/item",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const body = req.body ?? {};
    const foodId = String(body.food_id ?? "");
    const portionId = String(body.portion_id ?? "standard");
    const servings = body.servings === undefined ? 1 : Number(body.servings);
    const mealType = String(body.meal_type ?? "Snack");

    if (!["Breakfast", "Lunch", "Dinner", "Snack"].includes(mealType)) {
      throw new HttpError(422, "Invalid meal type.");
    }

    const food = FOOD_BY_ID[foodId];
    if (!food) {
      throw new HttpError(404, "That food is not in the catalogue.");
    }
    if (!Number.isFinite(servings) || servings <= 0 || servings > 10) {
      throw new HttpError(422, "Choose between 0 and 10 servings.");
    }
    const portion = foodPortions(food).find((item) => item.id === portionId);
    if (!portion) {
      throw new HttpError(422, "That portion is not available for this food.");
    }
    const grams = portion.grams * servings;
    if (!Number.isFinite(grams) || grams <= 0 || grams > 3000) {
      throw new HttpError(422, "The selected portion is outside the supported range.");
    }
    const portionLabel =
      servings === 1 ? portion.label : `${servings} x ${portion.label}`;
    const logged = saveFoodEntry(uid, foodId, grams, mealType, portionLabel);
    res.json({ logged: [logged], not_in_database: [] });
  })
);

app.delete(
  "/api/food/:id",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new HttpError(400, "Invalid food entry id.");
    }
    const deleted = store.deleteFood(uid, id);
    if (!deleted) {
      throw new HttpError(404, "Food entry not found.");
    }
    res.json({ deleted: true });
  })
);

app.post(
  "/api/food",
  wrap(async (req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const text = sanitizeInput(req.body?.text, 300);
    if (!text) {
      throw new HttpError(422, "Please describe a meal or pick a food from the catalogue.");
    }
    let items: Array<{ name?: unknown; grams?: unknown }> = [];

    if (KEY) {
      assertAiQuota(uid);
      const prompt =
        `Meal description: ${text}\n` +
        "Return a JSON array of objects with exactly these fields: name and grams. " +
        "The name MUST be one exact food ID from this catalogue: " +
        Object.keys(FOOD_BY_ID).join(", ") +
        ". Do not invent a catalogue item or calculate nutrition. JSON only.";
      try {
        const raw = await callGemini(
          prompt,
          "Extract food names and gram amounts only. Do not calculate calories or macros. Use only exact catalogue IDs supplied in the prompt.",
          true
        );
        recordAiUsage(uid);
        const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
        const decoded = JSON.parse(cleaned);
        if (Array.isArray(decoded)) {
          items = decoded;
        }
      } catch {
        items = [];
      }
    }

    if (!items.length) {
      items = fallbackParse(text);
    }

    const logged = [];
    const unknown: string[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rawName = String(item.name ?? "").trim();
      const foodId = resolveFood(rawName);
      if (!foodId) {
        if (rawName) unknown.push(rawName);
        continue;
      }
      const grams = Number(item.grams ?? 0);
      if (!Number.isFinite(grams) || grams <= 0 || grams > 2000) continue;
      const portionLabel = `Text entry (~${Math.round(grams)} g)`;
      logged.push(saveFoodEntry(uid, foodId, grams, "Snack", portionLabel));
    }

    res.json({ logged, not_in_database: unknown });
  })
);

app.get(
  "/api/dashboard",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    res.json(getDashboardData(uid));
  })
);

app.get(
  "/api/workout",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const profile = store.getProfile(uid);
    const queryAge = req.query.age_group;
    const ageGroup =
      queryAge === "teen" || queryAge === "adult"
        ? queryAge
        : (profile?.age_group ?? null);
    const queryLevel = typeof req.query.level === "string" ? req.query.level : "";
    const rawLevel: FitnessLevel =
      queryLevel === "beginner" || queryLevel === "intermediate" || queryLevel === "advanced"
        ? queryLevel
        : profile &&
            (profile.level === "beginner" ||
              profile.level === "intermediate" ||
              profile.level === "advanced")
          ? profile.level
          : "beginner";

    let level: FitnessLevel = rawLevel;
    if (ageGroup !== "adult" && level === "advanced") {
      level = "intermediate";
    }

    const rawMethod = typeof req.query.method === "string" ? req.query.method : "circuit";
    const method: TrainingMethod =
      rawMethod === "strength" ||
      rawMethod === "hiit" ||
      rawMethod === "mobility" ||
      rawMethod === "emom"
        ? rawMethod
        : "circuit";

    const equipmentStr =
      typeof req.query.equipment === "string"
        ? req.query.equipment.slice(0, 120)
        : (profile?.equipment ?? "none");

    const rawMinutes = Number(req.query.minutes ?? 30);
    const minutes = Number.isFinite(rawMinutes)
      ? Math.max(5, Math.min(45, Math.trunc(rawMinutes)))
      : 30;
    const totalSeconds = minutes * 60;
    const warmupSeconds =
      minutes === 5 ? 60 : Math.round((totalSeconds * 0.15) / 15) * 15;
    const cooldownSeconds = warmupSeconds;
    const circuitSeconds = totalSeconds - warmupSeconds - cooldownSeconds;

    const { moves, matchedEquipment } = buildExercisesForMethod(
      method,
      level,
      equipmentStr
    );
    const exerciseCount = minutes === 5 ? 4 : moves.length;
    const rounds =
      minutes === 5
        ? 1
        : Math.max(2, Math.min(6, Math.round(circuitSeconds / (exerciseCount * 60))));
    const slotSeconds = Math.floor(circuitSeconds / (exerciseCount * rounds));

    let activeRatio = 0.7;
    if (method === "strength") activeRatio = 0.58;
    else if (method === "hiit") activeRatio = ageGroup === "adult" ? 0.65 : 0.55;
    else if (method === "mobility") activeRatio = 0.82;
    else if (method === "emom") activeRatio = 0.67;

    const activeSeconds = Math.max(20, Math.min(50, Math.round(slotSeconds * activeRatio)));
    const recoverySeconds = Math.max(0, slotSeconds - activeSeconds);

    const exercises: Array<{
      name: string;
      block: string;
      sets: string;
      duration_seconds: number;
      rest_seconds: number;
      rounds: number;
      total_seconds: number;
      instructions: string;
    }> = [];

    const warmupCount = warmupSeconds < 90 ? 2 : 3;
    const warmupDurations = splitDurations(warmupSeconds, warmupCount);
    for (let i = 0; i < warmupCount; i++) {
      const [name, instructions] = WARMUP_ITEMS[i];
      const duration = warmupDurations[i];
      exercises.push({
        name,
        block: "Warm-up",
        sets: `${duration} seconds`,
        duration_seconds: duration,
        rest_seconds: 0,
        rounds: 1,
        total_seconds: duration,
        instructions,
      });
    }

    const blockTitle =
      method === "strength"
        ? "Strength sets"
        : method === "hiit"
          ? "HIIT intervals"
          : method === "mobility"
            ? "Mobility & core flow"
            : method === "emom"
              ? "EMOM blocks"
              : "Main circuit";

    for (const [name, instructions] of moves.slice(0, exerciseCount)) {
      const setsLabel =
        method === "strength"
          ? `${rounds} sets · ${activeSeconds} sec controlled tempo + ${recoverySeconds} sec rest`
          : method === "emom"
            ? `${rounds} rounds · ${activeSeconds} sec on + ${recoverySeconds} sec transition`
            : method === "mobility"
              ? `${rounds} rounds · ${activeSeconds} sec hold/flow + ${recoverySeconds} sec breath reset`
              : `${rounds} rounds · ${activeSeconds} sec movement + ${recoverySeconds} sec recovery`;

      exercises.push({
        name,
        block: blockTitle,
        sets: setsLabel,
        duration_seconds: activeSeconds,
        rest_seconds: recoverySeconds,
        rounds,
        total_seconds: slotSeconds * rounds,
        instructions,
      });
    }

    const cooldownDurations = splitDurations(cooldownSeconds, COOLDOWN_ITEMS.length);
    for (let i = 0; i < COOLDOWN_ITEMS.length; i++) {
      const [name, instructions] = COOLDOWN_ITEMS[i];
      const duration = cooldownDurations[i];
      exercises.push({
        name,
        block: "Cool-down",
        sets: `${duration} seconds`,
        duration_seconds: duration,
        rest_seconds: 0,
        rounds: 1,
        total_seconds: duration,
        instructions,
      });
    }

    const plannedSeconds = exercises.reduce((acc, item) => acc + item.total_seconds, 0);
    const eqSummary = matchedEquipment.length
      ? ` Tailored for your ${matchedEquipment.join(", ")}.`
      : " Bodyweight-friendly movements.";
    let note =
      `${METHOD_META[method].label} (${minutes} min): ${METHOD_META[method].description}${eqSummary} ` +
      "Move at a manageable pace; pause, adjust or skip any movement as needed. Stop if you feel pain, " +
      "dizziness or unwell. This is general activity guidance, not medical advice.";
    if (ageGroup !== "adult") {
      note +=
        " Under 18: prioritise enjoyable movement, technique and recovery; ask a qualified coach or trusted adult if unsure.";
    }

    const estimatedBurn = estimateWorkoutBurn(method, level, minutes, ageGroup);

    res.json({
      level,
      method,
      method_label: METHOD_META[method].label,
      matched_equipment: matchedEquipment,
      minutes,
      estimated_calories_burned: estimatedBurn,
      total_seconds: totalSeconds,
      planned_seconds: plannedSeconds,
      warmup_seconds: warmupSeconds,
      circuit_seconds: circuitSeconds,
      cooldown_seconds: cooldownSeconds,
      rounds,
      exercises,
      note,
    });
  })
);

app.post(
  "/api/workout/done",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const profile = store.getProfile(uid);
    const body = req.body ?? {};
    const minutes = Math.max(5, Math.min(45, Math.round(Number(body.minutes ?? 10) || 10)));
    const level = normalizeLevel(body.level ?? profile?.level);
    const method = normalizeMethod(body.method);
    const ageGroup = profile?.age_group ?? null;
    const rawBurn = Number(body.caloriesBurned);
    const caloriesBurned =
      Number.isFinite(rawBurn) && rawBurn >= 1 && rawBurn <= 2000
        ? Math.round(rawBurn)
        : estimateWorkoutBurn(method, level, minutes, ageGroup);
    const exercises = Array.isArray(body.exercises)
      ? body.exercises
          .slice(0, 15)
          .map((x: unknown) => String(x ?? "").trim().slice(0, 100))
          .filter(Boolean)
      : [];

    const saved = store.addWorkout({
      uid,
      day: todayIso(),
      minutes,
      level,
      method,
      caloriesBurned,
      exercises,
    });
    res.json({ ok: true, workout: saved });
  })
);

app.post(
  "/api/coach",
  wrap(async (req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const body = req.body ?? {};
    const question = sanitizeInput(body.question, 500);
    if (!question) {
      throw new HttpError(422, "Please enter a question for the coach.");
    }
    if (!KEY) {
      throw new HttpError(503, "GEMINI_API_KEY is not set on the server.");
    }
    assertAiQuota(uid);
    const d = getDashboardData(uid);
    const serverProfile = store.getProfile(uid);
    const clientProfile =
      body.profile && typeof body.profile === "object" ? body.profile : null;
    const p =
      serverProfile ??
      (clientProfile
        ? {
            displayName: sanitizeInput(clientProfile.displayName, 60),
            age_group: clientProfile.age_group === "adult" ? "adult" : "teen",
            goal: sanitizeInput(clientProfile.goal, 30),
            level: sanitizeInput(clientProfile.level, 20),
            equipment: sanitizeInput(clientProfile.equipment, 120),
            diet: sanitizeInput(clientProfile.diet, 80),
          }
        : null);

    const totals =
      body.totals && typeof body.totals === "object"
        ? {
            kcal: Math.max(0, Math.round(Number(body.totals.kcal ?? 0) || 0)),
            protein: Math.max(0, Math.round(Number(body.totals.protein ?? 0) || 0)),
            carbs: Math.max(0, Math.round(Number(body.totals.carbs ?? 0) || 0)),
            fat: Math.max(0, Math.round(Number(body.totals.fat ?? 0) || 0)),
          }
        : d.totals;

    const workoutsThisWeek =
      typeof body.workouts_this_week === "number" &&
      Number.isFinite(body.workouts_this_week)
        ? Math.max(0, Math.round(body.workouts_this_week))
        : d.workouts_this_week;

    const recentMeals = Array.isArray(body.meals)
      ? body.meals
          .slice(0, 15)
          .map(
            (m: Record<string, unknown>) =>
              `${sanitizeInput(m.meal_type || "Meal", 15)}: ${sanitizeInput(m.name, 60)} (${Math.max(0, Math.round(Number(m.kcal ?? 0) || 0))} kcal)`
          )
      : d.meals.slice(0, 15).map((m) => `${m.meal_type}: ${m.name} (${Math.round(m.kcal)} kcal)`);

    const recentMethods = Array.isArray(body.recent_methods)
      ? body.recent_methods.slice(0, 5).map((x: unknown) => sanitizeInput(x, 20)).filter(Boolean)
      : [];

    const monthlyWorkouts =
      typeof body.monthly_workouts === "number" && Number.isFinite(body.monthly_workouts)
        ? Math.max(0, Math.round(body.monthly_workouts))
        : null;
    const monthlyBurned =
      typeof body.monthly_kcal_burned === "number" && Number.isFinite(body.monthly_kcal_burned)
        ? Math.max(0, Math.round(body.monthly_kcal_burned))
        : null;

    const rules = p && p.age_group === "adult" ? COACH_RULES : COACH_RULES + TEEN_RULES;
    const profileSummary = p
      ? JSON.stringify({
          name: "displayName" in p ? p.displayName : undefined,
          goal: p.goal,
          level: p.level,
          equipment: p.equipment,
          diet: p.diet,
          age_group: p.age_group,
        })
      : "none";

    const monthlyNote =
      monthlyWorkouts !== null
        ? ` Current month workouts: ${monthlyWorkouts}${
            monthlyBurned !== null ? ` (~${monthlyBurned} kcal est. burned)` : ""
          }.`
        : "";

    const ctx =
      `User profile: ${profileSummary}. ` +
      `Today's macro totals: ${JSON.stringify(totals)}. ` +
      `Today's logged meals: ${recentMeals.length ? recentMeals.join("; ") : "none logged yet"}. ` +
      `Workouts this week: ${workoutsThisWeek}` +
      (recentMethods.length ? ` (recent styles: ${recentMethods.join(", ")})` : "") +
      "." +
      monthlyNote;

    const answer = await callGemini(`${ctx}\nQuestion: ${question}`, rules);
    recordAiUsage(uid);
    res.json({ answer });
  })
);

app.get(
  "/api/usage",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const { mine } = store.getAiUsageToday(uid, todayIso());
    res.json({ used: mine, limit: USER_LIMIT, retention_days: RETENTION_DAYS });
  })
);

app.get(
  "/api/export",
  wrap((req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const profile = store.getProfile(uid);
    res.json({
      profiles: profile ? [profile] : [],
      food: store.getAllFoodsForUser(uid),
      workouts: store.getAllWorkoutsForUser(uid),
    });
  })
);

app.get(
  "/api/export/pdf",
  wrap(async (req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const profile = store.getProfile(uid);
    const foods = store.getAllFoodsForUser(uid);
    const workoutDays = store.getWorkoutSessionsByDay(uid);
    const pdf = await generatePdfReport({ profile, foods, workoutDays });
    const filename = `fitai-report-${todayIso()}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(pdf);
  })
);

app.post(
  "/api/export/pdf",
  wrap(async (req, res) => {
    const uid = uidOk(req.headers["x-user-id"]);
    const body = req.body ?? {};
    const rawProfile = body.profile && typeof body.profile === "object" ? body.profile : null;
    const rawDisplayName = rawProfile ? sanitizeInput(rawProfile.displayName, 60) : "";
    const profile = rawProfile
      ? {
          uid,
          ...(rawDisplayName ? { displayName: rawDisplayName } : {}),
          age_group: rawProfile.age_group === "teen" ? ("teen" as const) : ("adult" as const),
          goal: sanitizeInput(rawProfile.goal, 30),
          level: sanitizeInput(rawProfile.level, 20),
          equipment: sanitizeInput(rawProfile.equipment, 120),
          diet: sanitizeInput(rawProfile.diet, 80),
        }
      : undefined;
    const foods = Array.isArray(body.foods)
      ? body.foods.slice(0, 500).map((f: Record<string, unknown>, idx: number) => ({
          id: idx + 1,
          uid,
          day: String(f.day ?? todayIso()).slice(0, 10),
          name: String(f.name ?? "").slice(0, 120),
          grams: Number(f.grams ?? 0) || 0,
          kcal: Number(f.kcal ?? 0) || 0,
          protein: Number(f.protein ?? 0) || 0,
          carbs: Number(f.carbs ?? 0) || 0,
          fat: Number(f.fat ?? 0) || 0,
          meal_type: String(f.meal_type ?? "Snack").slice(0, 20),
          portion: String(f.portion ?? "Standard serving").slice(0, 120),
        }))
      : [];
    const workoutDays = Array.isArray(body.workoutDays)
      ? body.workoutDays.slice(0, 180).map((w: Record<string, unknown>) => ({
          day: String(w.day ?? "").slice(0, 10),
          sessions: Number(w.sessions ?? 0) || 0,
          minutes: Number(w.minutes ?? 0) || 0,
          caloriesBurned: Number(w.caloriesBurned ?? 0) || 0,
        }))
      : [];
    const pdf = await generatePdfReport({ profile, foods, workoutDays });
    const filename = `fitai-report-${todayIso()}.pdf`;
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(pdf);
  })
);

const staticDir = path.join(process.cwd(), "static");
app.use("/static", express.static(staticDir));
app.get("/", (_req, res) => {
  res.sendFile(path.join(staticDir, "index.html"));
});

if (!process.env.VERCEL && !process.env.FITAI_NO_LISTEN) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`FitAI server listening on http://0.0.0.0:${PORT}`);
  });
}

export default app;
