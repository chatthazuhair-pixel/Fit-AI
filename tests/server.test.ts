import test from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";

process.env.FITAI_NO_LISTEN = "1";
process.env.GEMINI_API_KEY = "";

const { default: app } = await import("../server.js");
const { buildGuidedSteps, guidedTotalSeconds } = await import("../src/workoutGuide.js");
const { estimateWorkoutBurn } = await import("../src/workoutMetrics.js");

let baseUrl = "";
let server: ReturnType<typeof app.listen>;

test.before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
});

test.after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

test("security headers and user ID validation", async () => {
  const noUid = await fetch(`${baseUrl}/api/dashboard`);
  assert.equal(noUid.status, 400);
  assert.equal(noUid.headers.get("x-content-options") ?? noUid.headers.get("x-content-type-options"), "nosniff");
  assert.equal(noUid.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
  assert.equal(noUid.headers.get("x-powered-by"), null);

  const shortUid = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { "X-User-Id": "short" },
  });
  assert.equal(shortUid.status, 400);

  const badChars = await fetch(`${baseUrl}/api/dashboard`, {
    headers: { "X-User-Id": "../etc/passwd" },
  });
  assert.equal(badChars.status, 400);
});

test("profile validation, displayName persistence, and dashboard sync", async () => {
  const uid = "test_user_profile_01";
  const badAge = await fetch(`${baseUrl}/api/profile`, {
    method: "POST",
    headers: { "X-User-Id": uid, "Content-Type": "application/json" },
    body: JSON.stringify({ age_group: "child", goal: "strength", level: "beginner" }),
  });
  assert.equal(badAge.status, 422);

  const saveRes = await fetch(`${baseUrl}/api/profile`, {
    method: "POST",
    headers: { "X-User-Id": uid, "Content-Type": "application/json" },
    body: JSON.stringify({
      displayName: "Sam\nAthlete",
      age_group: "teen",
      goal: "strength",
      level: "advanced",
      equipment: "Dumbbells",
      diet: "Balanced",
    }),
  });
  assert.equal(saveRes.status, 200);

  const getRes = await fetch(`${baseUrl}/api/profile`, {
    headers: { "X-User-Id": uid },
  });
  assert.equal(getRes.status, 200);
  const prof = (await getRes.json()) as Record<string, string>;
  assert.equal(prof.displayName, "Sam Athlete");
  assert.equal(prof.age_group, "teen");
  assert.equal(prof.goal, "strength");
});

test("workout plan duration and guided steps match selected minutes across all methods", async () => {
  const uid = "test_user_workout_01";
  const methods = ["circuit", "strength", "hiit", "mobility", "emom"] as const;
  const durations = [5, 10, 15, 20, 30, 40];

  for (const method of methods) {
    for (const minutes of durations) {
      const res = await fetch(
        `${baseUrl}/api/workout?minutes=${minutes}&method=${method}&level=intermediate&age_group=adult`,
        { headers: { "X-User-Id": uid } }
      );
      assert.equal(res.status, 200);
      const plan = (await res.json()) as {
        minutes: number;
        rounds: number;
        planned_seconds: number;
        estimated_calories_burned: number;
        exercises: Array<{
          name: string;
          block: string;
          sets: string;
          duration_seconds: number;
          rest_seconds: number;
          rounds: number;
          total_seconds: number;
          instructions: string;
        }>;
      };

      const targetSeconds = minutes * 60;
      assert.ok(
        Math.abs(plan.planned_seconds - targetSeconds) <= 30,
        `${method} ${minutes}m planned_seconds=${plan.planned_seconds} expected ~${targetSeconds}`
      );

      const steps = buildGuidedSteps(plan.exercises);
      const guideSec = guidedTotalSeconds(steps);
      assert.equal(
        guideSec,
        plan.planned_seconds,
        `${method} ${minutes}m guidedTotalSeconds=${guideSec} must match planned_seconds=${plan.planned_seconds}`
      );
      if (minutes >= 10) {
        assert.ok(plan.rounds >= 2, `${method} ${minutes}m expected rounds >= 2`);
        const maxRoundSeen = Math.max(...steps.map((s) => s.round));
        assert.equal(maxRoundSeen, plan.rounds);
      }
      assert.ok(plan.estimated_calories_burned > 0 && plan.estimated_calories_burned <= 2000);
    }
  }
});

test("under-18 workout safeguard clamps advanced level to intermediate", async () => {
  const uid = "test_user_teen_safe_01";
  const res = await fetch(
    `${baseUrl}/api/workout?minutes=20&method=hiit&level=advanced&age_group=teen`,
    { headers: { "X-User-Id": uid } }
  );
  assert.equal(res.status, 200);
  const body = (await res.json()) as { level: string; note: string };
  assert.equal(body.level, "intermediate");
  assert.match(body.note, /Under 18/i);
});

test("food catalogue logging, input bounds, and deletion isolation", async () => {
  const uidA = "test_user_food_A01";
  const uidB = "test_user_food_B01";

  const badServings = await fetch(`${baseUrl}/api/food/item`, {
    method: "POST",
    headers: { "X-User-Id": uidA, "Content-Type": "application/json" },
    body: JSON.stringify({ food_id: "oats_dry", portion_id: "standard", servings: 25 }),
  });
  assert.equal(badServings.status, 422);

  const unknownFood = await fetch(`${baseUrl}/api/food/item`, {
    method: "POST",
    headers: { "X-User-Id": uidA, "Content-Type": "application/json" },
    body: JSON.stringify({ food_id: "not_a_food", portion_id: "standard", servings: 1 }),
  });
  assert.equal(unknownFood.status, 404);

  const logRes = await fetch(`${baseUrl}/api/food/item`, {
    method: "POST",
    headers: { "X-User-Id": uidA, "Content-Type": "application/json" },
    body: JSON.stringify({
      food_id: "oats_dry",
      portion_id: "standard",
      servings: 1,
      meal_type: "Breakfast",
    }),
  });
  assert.equal(logRes.status, 200);

  const dashA = (await (
    await fetch(`${baseUrl}/api/dashboard`, { headers: { "X-User-Id": uidA } })
  ).json()) as { meals: Array<{ id: number; name: string }> };
  assert.equal(dashA.meals.length, 1);
  const mealId = dashA.meals[0].id;

  // User B cannot delete User A's food entry
  const crossDelete = await fetch(`${baseUrl}/api/food/${mealId}`, {
    method: "DELETE",
    headers: { "X-User-Id": uidB },
  });
  assert.equal(crossDelete.status, 404);

  // User A can delete their own entry
  const ownDelete = await fetch(`${baseUrl}/api/food/${mealId}`, {
    method: "DELETE",
    headers: { "X-User-Id": uidA },
  });
  assert.equal(ownDelete.status, 200);
});

test("AI coach validates blank questions and returns graceful 503 without burning quota when key missing", async () => {
  const uid = "test_user_coach_01";

  const blankRes = await fetch(`${baseUrl}/api/coach`, {
    method: "POST",
    headers: { "X-User-Id": uid, "Content-Type": "application/json" },
    body: JSON.stringify({ question: "   \n  " }),
  });
  assert.equal(blankRes.status, 422);

  const coachRes = await fetch(`${baseUrl}/api/coach`, {
    method: "POST",
    headers: { "X-User-Id": uid, "Content-Type": "application/json" },
    body: JSON.stringify({ question: "Suggest a post-workout meal" }),
  });
  assert.equal(coachRes.status, 503);
  const errBody = (await coachRes.json()) as { detail: string };
  assert.doesNotMatch(errBody.detail, /AIza/i);

  const usageRes = await fetch(`${baseUrl}/api/usage`, { headers: { "X-User-Id": uid } });
  const usage = (await usageRes.json()) as { used: number; limit: number };
  assert.equal(usage.used, 0);
});

test("PDF export sanitizes emojis/non-ASCII and returns valid PDF header", async () => {
  const uid = "test_user_pdf_01";
  const pdfRes = await fetch(`${baseUrl}/api/export/pdf`, {
    method: "POST",
    headers: { "X-User-Id": uid, "Content-Type": "application/json" },
    body: JSON.stringify({
      profile: {
        displayName: "Alex 💪 — Test",
        age_group: "adult",
        goal: "strength",
        level: "intermediate",
        equipment: "Dumbbells",
        diet: "High-protein",
      },
      foods: [
        {
          day: "2026-12-06",
          name: "Greek Yogurt 🥣",
          portion: "1 cup",
          meal_type: "Breakfast",
          grams: 170,
          kcal: 100,
          protein: 17,
          carbs: 6,
          fat: 0.7,
        },
      ],
      workoutDays: [{ day: "2026-12-06", sessions: 1, minutes: 30, caloriesBurned: 200 }],
    }),
  });
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get("content-type"), "application/pdf");
  const buf = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(buf.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.ok(buf.length > 500);
});

test("MET calorie estimation scales safely with duration and intensity", () => {
  const mob10 = estimateWorkoutBurn("mobility", "beginner", 10, "teen");
  const hiit30 = estimateWorkoutBurn("hiit", "advanced", 30, "adult");
  assert.ok(mob10 >= 1 && mob10 < hiit30);
  assert.ok(hiit30 <= 2000);
});
