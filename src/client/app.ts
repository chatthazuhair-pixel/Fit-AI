import type { User } from "firebase/auth";
import {
  addCloudMeal,
  addCloudWorkout,
  deleteCloudMeal,
  fetchCloudMeals,
  fetchCloudProfile,
  fetchCloudWorkouts,
  saveCloudProfile,
  signInWithGoogle,
  signOutUser,
  subscribeAuth,
  type CloudMeal,
  type CloudProfile,
  type CloudWorkout,
  type TrainingMethod,
} from "./firebase.js";
import {
  TRAINING_METHOD_LABELS,
  estimateWorkoutBurn,
  normalizeLevel,
  normalizeMethod,
} from "../workoutMetrics.js";
import {
  buildGuidedSteps,
  formatMinutesSeconds,
  guidedTotalSeconds,
  type GuidedStep,
  type WorkoutExercisePlan,
} from "../workoutGuide.js";

interface PortionOption {
  id: string;
  label: string;
  grams: number;
}

interface CatalogFood {
  id: string;
  name: string;
  category: string;
  kcal_per_100g: number;
  protein_per_100g: number;
  carbs_per_100g: number;
  fat_per_100g: number;
  serving_g: number;
  serving_label: string;
  quick: boolean;
  portions: PortionOption[];
}

interface DashboardMeal {
  id?: string | number;
  name: string;
  grams: number;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  meal_type: string;
  portion: string;
}

interface DashboardPayload {
  meals: DashboardMeal[];
  totals: { kcal: number; protein: number; carbs: number; fat: number };
  week: Array<{ day: string; kcal: number }>;
  workouts_this_week: number;
}

type WorkoutExercise = WorkoutExercisePlan;

interface MealSuggestion {
  meal_type: CloudMeal["meal_type"];
  title: string;
  reason: string;
  items: Array<{ foodId: string; portionId: string; servings: number }>;
}

declare global {
  interface Window {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    Chart: any;
  }
}

const EQUIPMENT_PRESETS = [
  "None (bodyweight)",
  "Dumbbells",
  "Resistance bands",
  "Kettlebell",
  "Pull-up bar",
  "Yoga mat",
];

const DIET_PRESETS = [
  "Balanced",
  "High-protein",
  "Vegetarian",
  "Vegan",
  "Pescatarian",
  "Dairy-free",
];

const GOAL_LABELS: Record<string, string> = {
  general_fitness: "General fitness",
  strength: "Strength & muscle",
  healthy_eating: "Healthy eating",
  endurance: "Endurance & cardio",
  mobility: "Mobility & flexibility",
};

const METHOD_OPTIONS: Array<{ id: TrainingMethod; label: string; desc: string }> = [
  { id: "circuit", label: "Timed Circuit", desc: "Full-body flow + recovery" },
  { id: "strength", label: "Strength & Resistance", desc: "Controlled tempo & sets" },
  { id: "hiit", label: "HIIT Conditioning", desc: "Energetic cardio bursts" },
  { id: "mobility", label: "Mobility & Core", desc: "Posture, stretch & stability" },
  { id: "emom", label: "EMOM Rhythm", desc: "Minute-by-minute pacing" },
];

const guestUid =
  localStorage.getItem("uid") ||
  (() => {
    const id = crypto.randomUUID();
    localStorage.setItem("uid", id);
    return id;
  })();

const $ = <T extends HTMLElement = HTMLElement>(s: string): T =>
  document.querySelector(s) as T;

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string | null,
  text?: string | number | null
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = String(text);
  return node;
};

const css = (n: string): string =>
  getComputedStyle(document.documentElement).getPropertyValue(n).trim();

function localIsoDate(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function daysAgoLocalIso(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return localIsoDate(d);
}

function timeGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

function firstName(full: string | undefined | null): string {
  const trimmed = String(full || "").trim();
  if (!trimmed) return "";
  return trimmed.split(/\s+/)[0];
}

let currentUser: User | null = null;
let authReady = false;
let activeProfile: CloudProfile | null = null;
let needsRegistration = false;
let cloudMealsCache: CloudMeal[] = [];
let cloudWorkoutsCache: CloudWorkout[] = [];
let guestMealsCache: CloudMeal[] = [];
let guestWorkoutsCache: CloudWorkout[] = [];
let selectedHistoryMonth = localIsoDate().slice(0, 7);
let selectedHistoryDay = localIsoDate();

function activeActorUid(): string {
  return currentUser ? currentUser.uid : guestUid;
}

async function api<T = unknown>(
  path: string,
  method = "GET",
  body?: unknown,
  timeoutMs = 20000
): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const r = await fetch("/api/" + path, {
      method,
      headers: {
        "X-User-Id": activeActorUid(),
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    let j: Record<string, unknown> = {};
    try {
      j = (await r.json()) as Record<string, unknown>;
    } catch {
      j = {
        detail: "The server returned an unexpected response. Please try again.",
      };
    }
    if (!r.ok) {
      throw new Error(String(j.detail || "Something went wrong"));
    }
    return j as T;
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error("Request timed out. Please check your connection and try again.");
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

let toastTimer: number | undefined;
function toast(message: string): void {
  const e = $("#toast");
  e.textContent = message;
  e.classList.add("on");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => e.classList.remove("on"), 2800);
}

let currentView = "today";
function show(viewId: string): void {
  if (needsRegistration) return;
  currentView = viewId;
  document.querySelectorAll<HTMLElement>(".view").forEach((e) => {
    e.hidden = e.id !== viewId;
  });
  document
    .querySelectorAll<HTMLButtonElement>("#nav button")
    .forEach((b) => b.setAttribute("aria-current", String(b.dataset.v === viewId)));
  history.replaceState(null, "", "#" + viewId);
  if (viewId === "today") {
    void load();
  } else if (viewId === "meals") {
    renderMealSuggestions();
    renderQuickAddChips();
  } else if (viewId === "history") {
    renderHistoryView();
  } else if (viewId === "coach") {
    renderCoachContextAndPrompts();
  }
}

$("#nav").onclick = (e) => {
  const target = (e.target as HTMLElement).closest<HTMLElement>("[data-v]");
  if (target?.dataset.v) show(target.dataset.v);
};

// Charts
const MAC: Array<[keyof DashboardPayload["totals"], string, () => string]> = [
  ["protein", "Protein", () => css("--pro")],
  ["carbs", "Carbs", () => css("--carb")],
  ["fat", "Fat", () => css("--fat")],
];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let ringChart: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let weekChart: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let itemsChart: any = null;
const hiddenMacros = new Set<string>();
let lastDashboard: DashboardPayload = {
  meals: [],
  totals: { kcal: 0, protein: 0, carbs: 0, fat: 0 },
  week: [],
  workouts_this_week: 0,
};

function drawRing(): void {
  const t = lastDashboard.totals;
  const keys = MAC.filter((m) => !hiddenMacros.has(m[0]));
  const sum = keys.reduce((acc, m) => acc + t[m[0]], 0);
  if (ringChart) ringChart.destroy();
  window.Chart.defaults.color = css("--mut");
  ringChart = new window.Chart($("#ring"), {
    type: "doughnut",
    data: {
      labels: keys.map((m) => m[1]),
      datasets: [
        {
          data: sum ? keys.map((m) => t[m[0]]) : [1],
          backgroundColor: sum ? keys.map((m) => m[2]()) : [css("--line")],
          borderWidth: 0,
        },
      ],
    },
    options: {
      cutout: "72%",
      animation: { duration: 450 },
      plugins: {
        legend: { display: false },
        tooltip: {
          enabled: !!sum,
          callbacks: {
            label: (c: { label: string; parsed: number }) => ` ${c.label}: ${c.parsed} g`,
          },
        },
      },
    },
  });
}

function drawWeek(): void {
  const map = Object.fromEntries(lastDashboard.week.map((x) => [x.day, x.kcal]));
  const days: string[] = [];
  for (let i = 6; i >= 0; i--) {
    days.push(daysAgoLocalIso(i));
  }
  if (weekChart) weekChart.destroy();
  weekChart = new window.Chart($("#week"), {
    type: "bar",
    data: {
      labels: days.map((x) =>
        new Date(x + "T12:00:00").toLocaleDateString(undefined, { weekday: "short" })
      ),
      datasets: [
        {
          data: days.map((x) => map[x] || 0),
          borderRadius: 8,
          backgroundColor: days.map((_x, i) => (i === 6 ? css("--blue") : css("--line"))),
        },
      ],
    },
    options: {
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (c: { parsed: { y: number } }) => ` ${c.parsed.y} kcal`,
          },
        },
      },
      scales: {
        y: { beginAtZero: true, grid: { color: css("--line") } },
        x: { grid: { display: false } },
      },
    },
  });
}

function drawItems(): void {
  const m = lastDashboard.meals;
  if (itemsChart) itemsChart.destroy();
  $("#itemsEmpty").textContent = m.length
    ? ""
    : "Nothing logged yet. Add a meal in the Meals tab.";
  itemsChart = new window.Chart($("#items"), {
    type: "bar",
    data: {
      labels: m.map((x) => x.name),
      datasets: [
        {
          data: m.map((x) => Math.round(x.kcal)),
          borderRadius: 6,
          backgroundColor: css("--carb"),
        },
      ],
    },
    options: {
      indexAxis: "y",
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: (c: { parsed: { x: number } }) => ` ${c.parsed.x} kcal`,
          },
        },
      },
      scales: {
        x: { beginAtZero: true, grid: { color: css("--line") } },
        y: { grid: { display: false } },
      },
    },
  });
}

function buildCloudDashboard(): DashboardPayload {
  const today = localIsoDate();
  const since = daysAgoLocalIso(6);
  const todaysMeals: DashboardMeal[] = cloudMealsCache
    .filter((m) => m.day === today)
    .map((m) => ({
      id: m.id,
      name: m.name,
      grams: m.grams,
      kcal: m.kcal,
      protein: m.protein,
      carbs: m.carbs,
      fat: m.fat,
      meal_type: m.meal_type,
      portion: m.portion,
    }));

  const weekMap = new Map<string, number>();
  for (const m of cloudMealsCache) {
    if (m.day >= since) {
      weekMap.set(m.day, (weekMap.get(m.day) ?? 0) + m.kcal);
    }
  }
  const week = Array.from(weekMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([day, kcal]) => ({ day, kcal: Math.round(kcal) }));

  const sumField = (key: "kcal" | "protein" | "carbs" | "fat") =>
    Math.round(todaysMeals.reduce((acc, item) => acc + item[key], 0));

  const workoutsThisWeek = cloudWorkoutsCache.filter((w) => w.day >= since).length;

  return {
    meals: todaysMeals,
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

function renderTodayPersonalization(): void {
  const metaEl = document.getElementById("heroMeta");
  const focusTitle = document.getElementById("focusTitle");
  const focusCopy = document.getElementById("focusCopy");
  const focusBtn = document.getElementById("focusAction") as HTMLButtonElement | null;

  const p = activeProfile;
  if (p) {
    const name = firstName(p.displayName) || "there";
    $("#heroTitle").textContent = `${timeGreeting()}, ${name}.`;
    const goalPhrases: Record<string, string> = {
      general_fitness: "staying consistent with balanced movement and everyday nutrition",
      strength: "building strength progressively with your available gear",
      healthy_eating: "fueling your day with whole, nutrient-rich meals",
      endurance: "boosting stamina with steady conditioning sessions",
      mobility: "improving joint mobility, posture, and core control",
    };
    $("#heroCopy").textContent = `Your FitAI space is tailored around ${
      goalPhrases[p.goal] || "your personal fitness goals"
    }.`;

    if (metaEl) {
      const parts = [
        GOAL_LABELS[p.goal] || p.goal,
        p.level.charAt(0).toUpperCase() + p.level.slice(1),
        p.equipment || "Bodyweight",
        p.diet || "Balanced meals",
        `${lastDashboard.workouts_this_week} workout${
          lastDashboard.workouts_this_week === 1 ? "" : "s"
        } this week`,
      ];
      metaEl.textContent = parts.join(" · ");
      metaEl.hidden = false;
    }

    if (focusTitle && focusCopy && focusBtn) {
      const suggestedMethod: TrainingMethod =
        p.goal === "strength"
          ? "strength"
          : p.goal === "endurance"
            ? "hiit"
            : p.goal === "mobility"
              ? "mobility"
              : "circuit";
      const methodObj = METHOD_OPTIONS.find((m) => m.id === suggestedMethod)!;
      if (lastDashboard.meals.length === 0) {
        focusTitle.textContent = "Recommended next step: Log your first meal";
        focusCopy.textContent = `We prepared ${
          p.diet ? p.diet.toLowerCase() + " " : ""
        }meal suggestions tailored to your ${GOAL_LABELS[p.goal] || p.goal} goal.`;
        focusBtn.textContent = "View meal suggestions";
        focusBtn.onclick = () => show("meals");
      } else {
        focusTitle.textContent = `Recommended session: ${methodObj.label}`;
        focusCopy.textContent = `Matched to your ${p.level} level and ${
          p.equipment || "bodyweight"
        } setup.`;
        focusBtn.textContent = `Build ${methodObj.label} plan`;
        focusBtn.onclick = () => {
          selectedMethod = suggestedMethod;
          renderMethodSelector();
          show("train");
        };
      }
    }
  } else {
    $("#heroTitle").textContent = "Small steps. Stronger habits.";
    $("#heroCopy").textContent =
      "Build a routine that fits your day, your space, and your experience. Sign in with Google to register your profile and unlock personalized training and meal suggestions.";
    if (metaEl) {
      metaEl.textContent = `${lastDashboard.workouts_this_week} workout${
        lastDashboard.workouts_this_week === 1 ? "" : "s"
      } this week`;
      metaEl.hidden = false;
    }
    if (focusTitle && focusCopy && focusBtn) {
      focusTitle.textContent = "Personalize your FitAI experience";
      focusCopy.textContent =
        "Sign in with Google to set your age group, fitness level, equipment, and dietary preferences.";
      focusBtn.textContent = "Plan a quick workout";
      focusBtn.onclick = () => show("train");
    }
  }
}

function renderDashboard(): void {
  const t = lastDashboard.totals;
  $("#kcal").textContent = String(t.kcal);
  $("#wk").textContent = String(lastDashboard.workouts_this_week);
  renderTodayPersonalization();

  const box = $("#macros");
  box.innerHTML = "";
  MAC.forEach(([k, name, colorFn]) => {
    const b = el("button", "macro" + (hiddenMacros.has(k) ? " off" : ""));
    const dot = el("i");
    dot.style.background = colorFn();
    b.append(dot, el("span", null, name), el("strong", null, `${t[k]} g`));
    b.onclick = () => {
      if (hiddenMacros.has(k)) hiddenMacros.delete(k);
      else hiddenMacros.add(k);
      renderDashboard();
    };
    box.append(b);
  });

  drawRing();
  drawWeek();
  drawItems();

  const list = $("#mealList");
  list.innerHTML = "";
  if (lastDashboard.meals.length) {
    ["Breakfast", "Lunch", "Dinner", "Snack"].forEach((type) => {
      const group = lastDashboard.meals.filter(
        (m) => (m.meal_type || "Snack") === type
      );
      if (!group.length) return;
      const groupKcal = Math.round(group.reduce((acc, m) => acc + m.kcal, 0));
      const headerRow = el("div", "meal-group-head");
      headerRow.append(
        el("h3", "meal-group-title", type),
        el("span", "mut", `${groupKcal} kcal est.`)
      );
      list.append(headerRow);

      group.forEach((m) => {
        const row = el("div", "meal");
        const left = el("div", "meal-copy");
        left.append(el("b", null, m.name));
        left.append(
          el(
            "div",
            "mut",
            `${m.portion || "Standard serving"} · ~${Math.round(m.grams)} g · P ${Math.round(
              m.protein
            )}g / C ${Math.round(m.carbs)}g / F ${Math.round(m.fat)}g`
          )
        );
        const right = el("div", "meal-right");
        right.append(el("b", null, `${Math.round(m.kcal)} kcal`));
        if (m.id !== undefined) {
          const removeBtn = el("button", "btn ghost btn-xs", "Remove");
          removeBtn.type = "button";
          removeBtn.setAttribute("aria-label", `Remove ${m.name}`);
          removeBtn.onclick = () => void handleRemoveMeal(m.id!);
          right.append(removeBtn);
        }
        row.append(left, right);
        list.append(row);
      });
    });
  } else {
    list.append(
      el("p", "mut", "No meals logged yet today. Try a suggested meal or search the catalogue above.")
    );
  }
}

async function handleRemoveMeal(mealId: string | number): Promise<void> {
  try {
    if (currentUser) {
      await deleteCloudMeal(currentUser.uid, String(mealId));
    } else {
      await api(`food/${mealId}`, "DELETE");
    }
    toast("Meal entry removed");
    await load();
  } catch (e) {
    toast(e instanceof Error ? e.message : "Could not remove meal entry");
  }
}

async function load(): Promise<void> {
  try {
    if (currentUser) {
      const [meals, workouts] = await Promise.all([
        fetchCloudMeals(currentUser.uid),
        fetchCloudWorkouts(currentUser.uid, activeProfile?.age_group),
      ]);
      cloudMealsCache = meals;
      cloudWorkoutsCache = workouts;
      lastDashboard = buildCloudDashboard();
    } else {
      const [dash, exp] = await Promise.all([
        api<DashboardPayload>("dashboard"),
        api<{
          food?: Array<{
            id: number;
            day: string;
            name: string;
            meal_type?: string;
            portion?: string;
            grams: number;
            kcal: number;
            protein: number;
            carbs: number;
            fat: number;
          }>;
          workouts?: Array<{
            id: number;
            day: string;
            minutes?: number;
            level?: string;
            method?: string;
            caloriesBurned?: number;
            exercises?: string[];
          }>;
        }>("export"),
      ]);
      lastDashboard = dash;
      guestMealsCache = (exp.food || []).map((f) => ({
        id: String(f.id),
        day: f.day,
        foodId: "",
        name: f.name,
        meal_type: (f.meal_type as CloudMeal["meal_type"]) || "Snack",
        portion: f.portion || "Standard serving",
        grams: f.grams,
        kcal: f.kcal,
        protein: f.protein,
        carbs: f.carbs,
        fat: f.fat,
      }));
      guestWorkoutsCache = (exp.workouts || []).map((w) => {
        const method = normalizeMethod(w.method);
        const level = normalizeLevel(w.level);
        const minutes = Math.max(5, Math.min(45, Math.round(Number(w.minutes ?? 10) || 10)));
        return {
          id: String(w.id),
          day: w.day,
          minutes,
          level,
          method,
          caloriesBurned:
            typeof w.caloriesBurned === "number" && w.caloriesBurned > 0
              ? w.caloriesBurned
              : estimateWorkoutBurn(method, level, minutes, activeProfile?.age_group),
          exercises: Array.isArray(w.exercises) ? w.exercises : [],
        };
      });
    }
    renderDashboard();
    renderHistoryView();
    renderAccountCard();
    renderCoachContextAndPrompts();

    const u = await api<{ used: number; limit: number; retention_days: number }>("usage");
    $("#use").textContent = `AI questions today: ${u.used} of ${u.limit}`;
    $("#ret").textContent = currentUser
      ? `Signed in as ${activeProfile?.displayName || currentUser.displayName || "Athlete"}. Your profile, meals, and workouts are saved in Cloud Firestore.`
      : `Guest session mode. Sign in with Google to register your profile and save your data across devices.`;
  } catch (e) {
    toast(e instanceof Error ? e.message : "Could not refresh data");
  }
}

// Food catalogue, personalized meal suggestions, and live search
let foodCatalog: CatalogFood[] = [];
let activeCategory = "All";

function dietFlags(): {
  vegan: boolean;
  vegetarian: boolean;
  pescatarian: boolean;
  dairyFree: boolean;
  highProtein: boolean;
} {
  const d = (activeProfile?.diet || "").toLowerCase();
  const vegan = /vegan|plant[- ]based/.test(d);
  const vegetarian = vegan || /vegetarian|veggie/.test(d);
  const pescatarian = !vegetarian && /pescatarian/.test(d);
  const dairyFree = vegan || /dairy[- ]free|lactose/.test(d);
  const highProtein = /high[- ]?protein/.test(d) || activeProfile?.goal === "strength";
  return { vegan, vegetarian, pescatarian, dairyFree, highProtein };
}

function isFoodAllowedForDiet(foodId: string): boolean {
  const flags = dietFlags();
  const meat = new Set([
    "chicken_breast_cooked",
    "chicken_thigh_cooked",
    "turkey_breast_cooked",
    "beef_steak_cooked",
    "ground_beef_cooked",
    "pork_tenderloin_cooked",
  ]);
  const fish = new Set([
    "salmon_cooked",
    "cod_cooked",
    "tilapia_cooked",
    "haddock_cooked",
    "trout_cooked",
    "mackerel_cooked",
    "sardines_canned",
    "pollock_cooked",
    "catfish_cooked",
    "halibut_cooked",
    "sardines_fresh_cooked",
    "tuna_canned",
    "shrimp_cooked",
  ]);
  const dairy = new Set([
    "milk_whole",
    "milk_skim",
    "greek_yogurt_plain",
    "yogurt_plain",
    "cheddar_cheese",
    "mozzarella_cheese",
    "cottage_cheese",
    "butter",
  ]);
  if (flags.vegan && (meat.has(foodId) || fish.has(foodId) || dairy.has(foodId) || foodId === "egg_boiled")) {
    return false;
  }
  if (flags.vegetarian && (meat.has(foodId) || fish.has(foodId))) {
    return false;
  }
  if (flags.pescatarian && meat.has(foodId)) {
    return false;
  }
  if (flags.dairyFree && dairy.has(foodId)) {
    return false;
  }
  return true;
}

function buildPersonalizedMealSuggestions(): MealSuggestion[] {
  const flags = dietFlags();
  const goal = activeProfile?.goal || "general_fitness";

  if (flags.vegan) {
    return [
      {
        meal_type: "Breakfast",
        title: "Oats, Soy Milk & Blueberries",
        reason: "Warm plant-based complex carbs and fiber to start the day",
        items: [
          { foodId: "oats_dry", portionId: "standard", servings: 1 },
          { foodId: "soy_milk_unsweetened", portionId: "standard", servings: 1 },
          { foodId: "blueberries_raw", portionId: "standard", servings: 1 },
        ],
      },
      {
        meal_type: "Lunch",
        title: "Quinoa, Chickpea & Avocado Bowl",
        reason: "Complete plant protein and healthy fats",
        items: [
          { foodId: "quinoa_cooked", portionId: "standard", servings: 1 },
          { foodId: "chickpeas_cooked", portionId: "half", servings: 1 },
          { foodId: "avocado_raw", portionId: "standard", servings: 1 },
        ],
      },
      {
        meal_type: "Dinner",
        title: "Firm Tofu, Brown Rice & Broccoli",
        reason: "Balanced evening recovery plate",
        items: [
          { foodId: "tofu_firm", portionId: "double", servings: 1 },
          { foodId: "brown_rice_cooked", portionId: "standard", servings: 1 },
          { foodId: "broccoli_cooked", portionId: "standard", servings: 1 },
        ],
      },
      {
        meal_type: "Snack",
        title: "Apple & Peanut Butter",
        reason: "Crisp fruit paired with satisfying nut butter",
        items: [
          { foodId: "apple_raw", portionId: "standard", servings: 1 },
          { foodId: "peanut_butter", portionId: "standard", servings: 1 },
        ],
      },
    ];
  }

  if (flags.vegetarian) {
    return [
      {
        meal_type: "Breakfast",
        title: flags.dairyFree
          ? "Whole-Wheat Toast, Boiled Eggs & Tomato"
          : "Greek Yogurt, Oats & Strawberries",
        reason: "Steady energy with vegetarian protein",
        items: flags.dairyFree
          ? [
              { foodId: "whole_wheat_bread", portionId: "double", servings: 1 },
              { foodId: "egg_boiled", portionId: "double", servings: 1 },
              { foodId: "tomato_raw", portionId: "standard", servings: 1 },
            ]
          : [
              { foodId: "greek_yogurt_plain", portionId: "standard", servings: 1 },
              { foodId: "oats_dry", portionId: "standard", servings: 1 },
              { foodId: "strawberries_raw", portionId: "standard", servings: 1 },
            ],
      },
      {
        meal_type: "Lunch",
        title: "Lentils, Brown Rice & Spinach",
        reason: "Rich in plant protein, iron, and slow-release carbs",
        items: [
          { foodId: "lentils_cooked", portionId: "standard", servings: 1 },
          { foodId: "brown_rice_cooked", portionId: "half", servings: 1 },
          { foodId: "spinach_raw", portionId: "standard", servings: 1 },
        ],
      },
      {
        meal_type: "Dinner",
        title: "Tempeh, Sweet Potato & Zucchini",
        reason: "Wholesome dinner tailored to your goals",
        items: [
          { foodId: "tempeh", portionId: "standard", servings: 1 },
          { foodId: "sweet_potato_baked", portionId: "standard", servings: 1 },
          { foodId: "zucchini_cooked", portionId: "standard", servings: 1 },
        ],
      },
      {
        meal_type: "Snack",
        title: "Banana & Almonds",
        reason: "Quick everyday energy boost",
        items: [
          { foodId: "banana_raw", portionId: "standard", servings: 1 },
          { foodId: "almonds_raw", portionId: "standard", servings: 1 },
        ],
      },
    ];
  }

  if (flags.highProtein || goal === "strength") {
    return [
      {
        meal_type: "Breakfast",
        title: flags.dairyFree
          ? "Boiled Eggs, Whole-Wheat Toast & Avocado"
          : "Greek Yogurt, Oats & Blueberries",
        reason: "High-protein start to support strength recovery",
        items: flags.dairyFree
          ? [
              { foodId: "egg_boiled", portionId: "double", servings: 1 },
              { foodId: "whole_wheat_bread", portionId: "double", servings: 1 },
              { foodId: "avocado_raw", portionId: "half", servings: 1 },
            ]
          : [
              { foodId: "greek_yogurt_plain", portionId: "standard", servings: 1 },
              { foodId: "oats_dry", portionId: "standard", servings: 1 },
              { foodId: "blueberries_raw", portionId: "standard", servings: 1 },
            ],
      },
      {
        meal_type: "Lunch",
        title: flags.pescatarian
          ? "Tuna, Quinoa & Cucumber Salad"
          : "Chicken Breast, White Rice & Broccoli",
        reason: "Lean protein paired with post-training carbohydrates",
        items: flags.pescatarian
          ? [
              { foodId: "tuna_canned", portionId: "double", servings: 1 },
              { foodId: "quinoa_cooked", portionId: "standard", servings: 1 },
              { foodId: "cucumber_raw", portionId: "standard", servings: 1 },
            ]
          : [
              { foodId: "chicken_breast_cooked", portionId: "standard", servings: 1 },
              { foodId: "white_rice_cooked", portionId: "standard", servings: 1 },
              { foodId: "broccoli_cooked", portionId: "standard", servings: 1 },
            ],
      },
      {
        meal_type: "Dinner",
        title: "Salmon, Sweet Potato & Spinach",
        reason: "Omega-3 protein with micronutrient-rich greens",
        items: [
          { foodId: "salmon_cooked", portionId: "standard", servings: 1 },
          { foodId: "sweet_potato_baked", portionId: "standard", servings: 1 },
          { foodId: "spinach_raw", portionId: "standard", servings: 1 },
        ],
      },
      {
        meal_type: "Snack",
        title: flags.dairyFree ? "Edamame & Apple" : "Cottage Cheese & Kiwi",
        reason: "Light, protein-rich between-meal option",
        items: flags.dairyFree
          ? [
              { foodId: "edamame_cooked", portionId: "half", servings: 1 },
              { foodId: "apple_raw", portionId: "standard", servings: 1 },
            ]
          : [
              { foodId: "cottage_cheese", portionId: "standard", servings: 1 },
              { foodId: "kiwi_raw", portionId: "standard", servings: 1 },
            ],
      },
    ];
  }

  return [
    {
      meal_type: "Breakfast",
      title: "Eggs, Whole-Wheat Toast & Orange",
      reason: "Balanced protein, whole grains, and vitamin C",
      items: [
        { foodId: "egg_boiled", portionId: "double", servings: 1 },
        { foodId: "whole_wheat_bread", portionId: "standard", servings: 1 },
        { foodId: "orange_raw", portionId: "standard", servings: 1 },
      ],
    },
    {
      meal_type: "Lunch",
      title: flags.pescatarian
        ? "Cod Fillet, Brown Rice & Green Peas"
        : "Turkey Breast, Pasta & Bell Pepper",
      reason: "Steady afternoon energy without feeling heavy",
      items: flags.pescatarian
        ? [
            { foodId: "cod_cooked", portionId: "standard", servings: 1 },
            { foodId: "brown_rice_cooked", portionId: "standard", servings: 1 },
            { foodId: "green_peas_cooked", portionId: "half", servings: 1 },
          ]
        : [
            { foodId: "turkey_breast_cooked", portionId: "standard", servings: 1 },
            { foodId: "pasta_cooked", portionId: "standard", servings: 1 },
            { foodId: "red_bell_pepper_raw", portionId: "standard", servings: 1 },
          ],
    },
    {
      meal_type: "Dinner",
      title: "Salmon, Baked Potato & Broccoli",
      reason: "Simple, nourishing everyday dinner",
      items: [
        { foodId: "salmon_cooked", portionId: "standard", servings: 1 },
        { foodId: "potato_baked", portionId: "standard", servings: 1 },
        { foodId: "broccoli_cooked", portionId: "standard", servings: 1 },
      ],
    },
    {
      meal_type: "Snack",
      title: "Carrots, Hummus & Walnuts",
      reason: "Crunchy fiber and healthy fats",
      items: [
        { foodId: "carrots_raw", portionId: "standard", servings: 1 },
        { foodId: "hummus", portionId: "standard", servings: 1 },
        { foodId: "walnuts_raw", portionId: "half", servings: 1 },
      ],
    },
  ];
}

function renderMealSuggestions(): void {
  const container = document.getElementById("mealSuggestions");
  const subtitle = document.getElementById("mealSugSub");
  if (!container || !foodCatalog.length) return;

  if (subtitle) {
    if (activeProfile) {
      subtitle.textContent = `Tailored for ${firstName(activeProfile.displayName) || "you"} (${
        GOAL_LABELS[activeProfile.goal] || activeProfile.goal
      } · ${activeProfile.diet || "Balanced"})`;
    } else {
      subtitle.textContent =
        "Everyday balanced ideas from the FitAI catalogue. Sign in to tailor these to your dietary style.";
    }
  }

  container.innerHTML = "";
  const suggestions = buildPersonalizedMealSuggestions();
  suggestions.forEach((sug) => {
    let totalKcal = 0;
    let totalPro = 0;
    const itemLabels: string[] = [];
    for (const part of sug.items) {
      const f = foodCatalog.find((item) => item.id === part.foodId);
      if (!f) continue;
      const portion = f.portions.find((p) => p.id === part.portionId) || f.portions[1] || f.portions[0];
      const grams = portion.grams * part.servings;
      totalKcal += (f.kcal_per_100g * grams) / 100;
      totalPro += (f.protein_per_100g * grams) / 100;
      itemLabels.push(f.name);
    }

    const card = el("div", "sug-card");
    const top = el("div", "sug-top");
    top.append(
      el("span", "sug-slot", sug.meal_type),
      el("span", "mut", `~${Math.round(totalKcal)} kcal · ${Math.round(totalPro)}g protein`)
    );
    card.append(top);
    card.append(el("b", "sug-title", sug.title));
    card.append(el("div", "mut sug-items", itemLabels.join(" + ")));
    card.append(el("div", "mut sug-reason", sug.reason));

    const btn = el("button", "btn ghost btn-sm", `+ Log ${sug.meal_type}`);
    btn.type = "button";
    btn.onclick = async () => {
      btn.disabled = true;
      btn.textContent = "Logging…";
      try {
        for (const part of sug.items) {
          const f = foodCatalog.find((item) => item.id === part.foodId);
          if (f) {
            await logCatalogItemDirect(f, part.portionId, part.servings, sug.meal_type);
          }
        }
        toast(`Logged ${sug.title} to ${sug.meal_type}`);
        await load();
      } catch (e) {
        toast(e instanceof Error ? e.message : "Could not log meal");
      } finally {
        btn.disabled = false;
        btn.textContent = `+ Log ${sug.meal_type}`;
      }
    };
    card.append(btn);
    container.append(card);
  });
}

function selectedFood(): CatalogFood | undefined {
  const value = $<HTMLInputElement>("#foodSearch").value.trim().toLocaleLowerCase();
  return foodCatalog.find(
    (f) => f.name.toLocaleLowerCase() === value || f.id === value
  );
}

function updateDatalistOptions(): void {
  const dl = $("#foodOptions");
  dl.innerHTML = "";
  const filtered =
    activeCategory === "All"
      ? foodCatalog
      : foodCatalog.filter((f) => f.category === activeCategory);
  filtered.forEach((food) => {
    const option = el("option");
    option.value = food.name;
    option.label = food.category;
    dl.append(option);
  });
}

function renderSearchResults(): void {
  const box = document.getElementById("foodSearchResults");
  if (!box) return;
  const queryText = $<HTMLInputElement>("#foodSearch").value.trim().toLocaleLowerCase();
  if (!queryText || selectedFood()) {
    box.innerHTML = "";
    box.hidden = true;
    return;
  }
  const pool =
    activeCategory === "All"
      ? foodCatalog
      : foodCatalog.filter((f) => f.category === activeCategory);
  const matches = pool
    .filter(
      (f) =>
        f.name.toLocaleLowerCase().includes(queryText) ||
        f.category.toLocaleLowerCase().includes(queryText)
    )
    .slice(0, 6);

  box.innerHTML = "";
  if (!matches.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  matches.forEach((food) => {
    const row = el("button", "search-hit");
    row.type = "button";
    const left = el("span", null, food.name);
    const right = el(
      "span",
      "mut",
      `${food.category} · ${Math.round((food.kcal_per_100g * food.serving_g) / 100)} kcal / ${food.serving_label}`
    );
    row.append(left, right);
    row.onclick = () => {
      $<HTMLInputElement>("#foodSearch").value = food.name;
      box.innerHTML = "";
      box.hidden = true;
      onFoodSearch();
    };
    box.append(row);
  });
}

function updatePortionOptions(food: CatalogFood | undefined): void {
  const select = $<HTMLSelectElement>("#portionSelect");
  select.innerHTML = "";
  if (!food) {
    const o = el("option", null, "Choose a food first");
    o.value = "";
    select.append(o);
    return;
  }
  food.portions.forEach((portion) => {
    const option = el("option", null, portion.label);
    option.value = portion.id;
    select.append(option);
  });
  select.value = "standard";
}

function updateFoodHint(): void {
  const food = selectedFood();
  const portionId = $<HTMLSelectElement>("#portionSelect").value;
  const servings = Number($<HTMLSelectElement>("#servingsSelect").value);
  if (!food) {
    $("#foodHint").textContent =
      "Search and pick any food above to preview calories and macros.";
    return;
  }
  const portion = food.portions.find((p) => p.id === portionId);
  if (!portion) {
    $("#foodHint").textContent = `${food.category} - select a portion size.`;
    return;
  }
  const ratio = (portion.grams * servings) / 100;
  const kcal = Math.round(food.kcal_per_100g * ratio);
  const pro = Math.round(food.protein_per_100g * ratio);
  const carb = Math.round(food.carbs_per_100g * ratio);
  const fat = Math.round(food.fat_per_100g * ratio);
  $("#foodHint").textContent = `${kcal} kcal est. · P ${pro}g · C ${carb}g · F ${fat}g (${servings} × ${portion.label})`;
}

function onFoodSearch(): void {
  renderSearchResults();
  const food = selectedFood();
  updatePortionOptions(food);
  updateFoodHint();
}

async function logCatalogItemDirect(
  food: CatalogFood,
  portionId: string,
  servings: number,
  mealType: CloudMeal["meal_type"]
): Promise<void> {
  const portion = food.portions.find((p) => p.id === portionId) ?? food.portions[0];
  const grams = portion.grams * Number(servings);
  const ratio = grams / 100.0;
  const kcal = Math.round(food.kcal_per_100g * ratio * 10) / 10;
  const protein = Math.round(food.protein_per_100g * ratio * 10) / 10;
  const carbs = Math.round(food.carbs_per_100g * ratio * 10) / 10;
  const fat = Math.round(food.fat_per_100g * ratio * 10) / 10;
  const portionLabel =
    Number(servings) === 1 ? portion.label : `${servings} x ${portion.label}`;

  if (currentUser) {
    await addCloudMeal(currentUser.uid, {
      day: localIsoDate(),
      foodId: food.id,
      name: food.name,
      meal_type: mealType,
      portion: portionLabel,
      grams: Math.round(grams * 10) / 10,
      kcal,
      protein,
      carbs,
      fat,
    });
  } else {
    await api("food/item", "POST", {
      food_id: food.id,
      portion_id: portionId,
      servings: Number(servings),
      meal_type: mealType,
    });
  }
}

async function addCatalogFood(
  food: CatalogFood,
  portionId = "standard",
  servings = 1
): Promise<void> {
  try {
    const mealType = $<HTMLSelectElement>("#mealType").value as CloudMeal["meal_type"];
    const portion = food.portions.find((p) => p.id === portionId) ?? food.portions[0];
    const kcal = Math.round((food.kcal_per_100g * portion.grams * Number(servings)) / 100);
    await logCatalogItemDirect(food, portionId, servings, mealType);
    toast(`Added to ${mealType}: ${food.name} · ${kcal} kcal est.`);

    $<HTMLInputElement>("#foodSearch").value = "";
    const box = document.getElementById("foodSearchResults");
    if (box) {
      box.innerHTML = "";
      box.hidden = true;
    }
    updatePortionOptions(undefined);
    $<HTMLSelectElement>("#servingsSelect").value = "1";
    updateFoodHint();
    await load();
  } catch (e) {
    toast(e instanceof Error ? e.message : "Could not add food");
  }
}

function renderQuickAddChips(): void {
  const quickBox = $("#quick");
  quickBox.innerHTML = "";
  const allowedQuick = foodCatalog.filter(
    (food) => food.quick && isFoodAllowedForDiet(food.id)
  );
  const itemsToShow = allowedQuick.length
    ? allowedQuick
    : foodCatalog.filter((f) => isFoodAllowedForDiet(f.id)).slice(0, 6);

  itemsToShow.forEach((food) => {
    const button = el("button", "chip", `+ ${food.name}`);
    button.type = "button";
    button.onclick = () => void addCatalogFood(food, "standard", 1);
    quickBox.append(button);
  });
}

async function initFoodCatalog(): Promise<void> {
  try {
    const response = await api<{ foods: CatalogFood[] }>("foods");
    foodCatalog = response.foods || [];

    const categories = ["All", ...Array.from(new Set(foodCatalog.map((f) => f.category)))];
    const catBox = document.getElementById("foodCategories");
    if (catBox) {
      catBox.innerHTML = "";
      categories.forEach((cat) => {
        const btn = el("button", "chip", cat);
        btn.type = "button";
        btn.setAttribute("aria-pressed", String(cat === activeCategory));
        btn.onclick = () => {
          activeCategory = cat;
          catBox.querySelectorAll("button").forEach((b) =>
            b.setAttribute("aria-pressed", String(b === btn))
          );
          updateDatalistOptions();
          renderSearchResults();
        };
        catBox.append(btn);
      });
    }

    updateDatalistOptions();
    renderQuickAddChips();
    renderMealSuggestions();
    if (foodCatalog.length) {
      $("#foodHint").textContent =
        "Search and pick any food above to preview calories and macros.";
    }
  } catch (e) {
    $("#foodHint").textContent =
      "The food catalogue could not be loaded. Please refresh and try again.";
    toast(e instanceof Error ? e.message : "Could not load food catalogue");
  }
}

$("#foodSearch").oninput = onFoodSearch;
$("#portionSelect").onchange = updateFoodHint;
$("#servingsSelect").onchange = updateFoodHint;
$("#addSelectedFood").onclick = () => {
  const food = selectedFood();
  if (!food) {
    toast("Choose an exact food from the suggestions.");
    return;
  }
  void addCatalogFood(
    food,
    $<HTMLSelectElement>("#portionSelect").value,
    Number($<HTMLSelectElement>("#servingsSelect").value)
  );
};

// Equipment & Diet chip helpers (used in both Onboarding and Train setup)
function initChipSelector(
  containerId: string,
  presets: string[],
  multiSelect: boolean
): void {
  const box = document.getElementById(containerId);
  if (!box) return;
  box.innerHTML = "";
  presets.forEach((label) => {
    const btn = el("button", "chip", label);
    btn.type = "button";
    btn.dataset.val = label;
    btn.setAttribute("aria-pressed", "false");
    btn.onclick = () => {
      if (multiSelect) {
        const pressed = btn.getAttribute("aria-pressed") === "true";
        if (label.startsWith("None")) {
          box.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", "false"));
          btn.setAttribute("aria-pressed", String(!pressed));
        } else {
          const noneBtn = box.querySelector('[data-val^="None"]');
          if (noneBtn) noneBtn.setAttribute("aria-pressed", "false");
          btn.setAttribute("aria-pressed", String(!pressed));
        }
      } else {
        box.querySelectorAll("button").forEach((b) =>
          b.setAttribute("aria-pressed", String(b === btn))
        );
      }
    };
    box.append(btn);
  });
}

function getSelectedChips(containerId: string): string[] {
  const box = document.getElementById(containerId);
  if (!box) return [];
  return Array.from(box.querySelectorAll<HTMLButtonElement>('button[aria-pressed="true"]')).map(
    (b) => b.dataset.val || b.textContent || ""
  );
}

function setSelectedChipsFromString(containerId: string, value: string): void {
  const box = document.getElementById(containerId);
  if (!box) return;
  const lower = value.toLowerCase();
  box.querySelectorAll<HTMLButtonElement>("button").forEach((btn) => {
    const label = (btn.dataset.val || "").toLowerCase();
    const key = label.split(" ")[0];
    const match =
      (label.startsWith("none") && (!lower.trim() || lower.includes("none"))) ||
      (key && lower.includes(key));
    btn.setAttribute("aria-pressed", String(Boolean(match)));
  });
}

// Onboarding Registration & Profile Management
function syncViewVisibility(): void {
  const regView = document.getElementById("onboardingView");
  const navEl = document.getElementById("nav");
  const guestCard = document.getElementById("guestWelcome");

  if (needsRegistration && currentUser) {
    if (regView) regView.hidden = false;
    if (navEl) navEl.hidden = true;
    if (guestCard) guestCard.hidden = true;
    document.querySelectorAll<HTMLElement>(".view").forEach((v) => {
      v.hidden = true;
    });
    const regNameInput = document.getElementById("reg_name") as HTMLInputElement | null;
    if (regNameInput && !regNameInput.value) {
      regNameInput.value = currentUser.displayName || "";
    }
    return;
  }

  if (regView) regView.hidden = true;
  if (navEl) navEl.hidden = false;
  if (guestCard) guestCard.hidden = !authReady || !!currentUser;
  show(currentView || "today");
}

function applyProfileToUi(p: CloudProfile | null): void {
  activeProfile = p;
  if (p) {
    const nameEl = document.getElementById("prof_name") as HTMLInputElement | null;
    if (nameEl) nameEl.value = p.displayName || "";
    $<HTMLSelectElement>("#age").value = p.age_group;
    $<HTMLSelectElement>("#goal").value = p.goal;
    $<HTMLSelectElement>("#level").value = p.level;
    $<HTMLInputElement>("#equip").value = p.equipment || "";
    $<HTMLInputElement>("#diet").value = p.diet || "";
    setSelectedChipsFromString("profEquipChips", p.equipment || "");
    setSelectedChipsFromString("profDietChips", p.diet || "");
  }
  renderTodayPersonalization();
  renderQuickAddChips();
  renderMealSuggestions();
  renderHistoryView();
  renderCoachContextAndPrompts();
  renderAccountCard();
  renderAuthBar();
}

async function saveProf(payload: CloudProfile): Promise<boolean> {
  try {
    if (currentUser) {
      await saveCloudProfile(currentUser.uid, payload);
    } else {
      await api("profile", "POST", payload);
    }
    needsRegistration = false;
    applyProfileToUi(payload);
    syncViewVisibility();
    return true;
  } catch (e) {
    toast(e instanceof Error ? e.message : "Could not save profile");
    return false;
  }
}

async function initProfile(): Promise<void> {
  try {
    if (currentUser) {
      const p = await fetchCloudProfile(currentUser.uid);
      if (!p) {
        needsRegistration = true;
        applyProfileToUi(null);
      } else {
        needsRegistration = false;
        applyProfileToUi(p);
      }
    } else {
      needsRegistration = false;
      const p = await api<Partial<CloudProfile>>("profile");
      if (p.age_group) {
        applyProfileToUi({
          displayName: p.displayName || "Guest",
          age_group: p.age_group,
          goal: p.goal || "general_fitness",
          level:
            p.level === "intermediate" || p.level === "advanced" ? p.level : "beginner",
          equipment: p.equipment || "None",
          diet: p.diet || "Balanced",
        });
      } else {
        applyProfileToUi(null);
      }
    }
  } catch (e) {
    needsRegistration = false;
    applyProfileToUi(null);
    const msg = e instanceof Error ? e.message : "Could not load your saved profile";
    toast(msg.includes("permission") ? "Could not access Firestore profile. Check sign-in status." : msg);
  }
  syncViewVisibility();
}

// Registration form interactions
let regAge: "teen" | "adult" | "" = "";
let regGoal = "general_fitness";
let regLevel: CloudProfile["level"] = "beginner";

function bindSelectableCards(
  groupId: string,
  onSelect: (val: string) => void
): void {
  const group = document.getElementById(groupId);
  if (!group) return;
  group.onclick = (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-val]");
    if (!btn || !btn.dataset.val) return;
    group.querySelectorAll<HTMLButtonElement>("[data-val]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b === btn));
    });
    onSelect(btn.dataset.val);
  };
}

bindSelectableCards("regAgeGroup", (val) => {
  regAge = val === "teen" ? "teen" : "adult";
  const note = document.getElementById("reg_age_note");
  if (note) {
    note.textContent =
      regAge === "teen"
        ? "Under 18: FitAI prioritizes safe technique, balanced everyday meals, and enjoyable movement—no weight-loss diets."
        : "18 or older: Full access to all training methods and general fitness coaching.";
  }
});
bindSelectableCards("regGoalGroup", (val) => {
  regGoal = val;
});
bindSelectableCards("regLevelGroup", (val) => {
  regLevel = val === "intermediate" || val === "advanced" ? val : "beginner";
});

const regSubmit = document.getElementById("regSubmit") as HTMLButtonElement | null;
if (regSubmit) {
  regSubmit.onclick = async () => {
    const nameInput = document.getElementById("reg_name") as HTMLInputElement | null;
    const displayName = (nameInput?.value || "").trim();
    if (!displayName) {
      toast("Please enter your name to personalize your space.");
      nameInput?.focus();
      return;
    }
    if (!regAge) {
      toast("Please select your age group.");
      return;
    }

    const equipSelected = getSelectedChips("regEquipChips");
    const equipExtra = (
      (document.getElementById("reg_equip_extra") as HTMLInputElement | null)?.value || ""
    ).trim();
    const equipment = [...equipSelected, equipExtra].filter(Boolean).join(", ") || "None (bodyweight)";

    const dietSelected = getSelectedChips("regDietChips");
    const dietExtra = (
      (document.getElementById("reg_diet_extra") as HTMLInputElement | null)?.value || ""
    ).trim();
    const diet = [...dietSelected, dietExtra].filter(Boolean).join(", ") || "Balanced";

    regSubmit.disabled = true;
    regSubmit.textContent = "Setting up your FitAI plan…";
    const ok = await saveProf({
      displayName: displayName.slice(0, 60),
      age_group: regAge,
      goal: regGoal,
      level: regLevel,
      equipment: equipment.slice(0, 120),
      diet: diet.slice(0, 80),
    });
    regSubmit.disabled = false;
    regSubmit.textContent = "Complete registration & start";
    if (ok) {
      toast(`Welcome to FitAI, ${firstName(displayName)}!`);
      await load();
    }
  };
}

const regLogout = document.getElementById("regLogout") as HTMLButtonElement | null;
if (regLogout) {
  regLogout.onclick = async () => {
    await signOutUser();
    toast("Logged out");
  };
}

// Train setup form save
$("#saveProfile").onclick = async () => {
  const ageVal = $<HTMLSelectElement>("#age").value;
  if (ageVal !== "teen" && ageVal !== "adult") {
    toast("Choose your age group first");
    return;
  }
  const nameVal =
    (document.getElementById("prof_name") as HTMLInputElement | null)?.value.trim() ||
    activeProfile?.displayName ||
    currentUser?.displayName ||
    "Athlete";

  const equipChips = getSelectedChips("profEquipChips");
  const equipInput = $<HTMLInputElement>("#equip").value.trim();
  const equipment = equipInput || equipChips.join(", ") || "None (bodyweight)";

  const dietChips = getSelectedChips("profDietChips");
  const dietInput = $<HTMLInputElement>("#diet").value.trim();
  const diet = dietInput || dietChips.join(", ") || "Balanced";

  const levelVal = $<HTMLSelectElement>("#level").value;
  const ok = await saveProf({
    displayName: nameVal.slice(0, 60),
    age_group: ageVal,
    goal: $<HTMLSelectElement>("#goal").value,
    level:
      levelVal === "intermediate" || levelVal === "advanced" ? levelVal : "beginner",
    equipment: equipment.slice(0, 120),
    diet: diet.slice(0, 80),
  });
  if (ok) toast("Profile updated");
};

// Workout planner & training methods
let mins = 10;
let selectedMethod: TrainingMethod = "circuit";

function renderMethodSelector(): void {
  const box = document.getElementById("methodChips");
  if (!box) return;
  box.innerHTML = "";
  METHOD_OPTIONS.forEach((m) => {
    const btn = el("button", "method-card");
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(m.id === selectedMethod));
    btn.append(el("b", null, m.label), el("span", "mut", m.desc));
    btn.onclick = () => {
      selectedMethod = m.id;
      renderMethodSelector();
    };
    box.append(btn);
  });
}

$("#mins").onclick = (e) => {
  const target = e.target as HTMLElement;
  if (!target.dataset.m) return;
  mins = +target.dataset.m;
  document
    .querySelectorAll("#mins .chip")
    .forEach((c) => c.setAttribute("aria-pressed", String(c === target)));
};

$("#heroWorkout").onclick = () => show("train");
$("#heroCoach").onclick = () => show("coach");
const heroMealBtn = document.getElementById("heroMeal");
if (heroMealBtn) heroMealBtn.onclick = () => show("meals");

let currentPlan: WorkoutExercise[] = [];
let currentGuidedSteps: GuidedStep[] = [];
let currentPlanLevel: CloudProfile["level"] = "beginner";
let currentPlanMethod: TrainingMethod = "circuit";
let guideIndex = 0;
let stepTimerId: number | undefined;
let stepRemaining = 0;
let stepRunning = false;

function stopStepTimer(): void {
  window.clearInterval(stepTimerId);
  stepTimerId = undefined;
  stepRunning = false;
  const toggleBtn = document.getElementById("guideTimerToggle");
  if (toggleBtn) toggleBtn.textContent = "Start timer";
}

function renderStepTimerDisplay(): void {
  const disp = document.getElementById("guideTimerDisplay");
  if (!disp) return;
  disp.textContent = formatMinutesSeconds(stepRemaining);
}

function updProgress(): void {
  const all = [...document.querySelectorAll<HTMLInputElement>("#plan input")];
  const n = all.filter((i) => i.checked).length;
  $("#pbar").style.width = `${all.length ? (n / all.length) * 100 : 0}%`;
  $<HTMLButtonElement>("#finish").disabled = !all.length || n < all.length;
}

function markExerciseDone(exerciseIndex: number): void {
  const checkboxes = document.querySelectorAll<HTMLInputElement>("#plan input");
  const box = checkboxes[exerciseIndex];
  if (box && !box.checked) {
    box.checked = true;
    box.closest(".ex")?.classList.add("done");
    updProgress();
  }
}

function showGuide(i: number): void {
  if (!currentGuidedSteps.length) return;
  stopStepTimer();
  guideIndex = Math.max(0, Math.min(i, currentGuidedSteps.length - 1));
  const step = currentGuidedSteps[guideIndex];
  $("#guideCard").hidden = false;
  const roundLabel =
    step.totalRounds > 1 ? ` · ROUND ${step.round} OF ${step.totalRounds}` : "";
  $("#guideStep").textContent =
    `${step.block.toUpperCase()}${roundLabel} · STEP ${guideIndex + 1} OF ${currentGuidedSteps.length}`;
  $("#guideName").textContent = step.name;
  $("#guideInstructions").textContent =
    step.instructions || "Move slowly and stay within a comfortable range.";
  $("#guideSets").textContent = step.sets;
  $<HTMLButtonElement>("#guidePrev").disabled = guideIndex === 0;
  $("#guideNext").textContent =
    guideIndex === currentGuidedSteps.length - 1
      ? "Back to workout"
      : step.kind === "rest"
        ? "Skip rest"
        : "Next step";

  stepRemaining = step.seconds || 30;
  renderStepTimerDisplay();

  [...document.querySelectorAll<HTMLElement>("#plan .ex")].forEach(
    (e, j) => (e.style.borderColor = j === step.exerciseIndex ? css("--blue") : css("--line"))
  );
}

$("#startGuide").onclick = () => showGuide(0);
$("#guidePrev").onclick = () => showGuide(guideIndex - 1);
$("#guideNext").onclick = () => {
  stopStepTimer();
  if (guideIndex < currentGuidedSteps.length - 1) showGuide(guideIndex + 1);
  else $("#guideCard").hidden = true;
};

const guideTimerToggle = document.getElementById("guideTimerToggle");
const guideTimerReset = document.getElementById("guideTimerReset");
if (guideTimerToggle) {
  guideTimerToggle.onclick = () => {
    if (stepRunning) {
      stopStepTimer();
      return;
    }
    const activeStep = currentGuidedSteps[guideIndex];
    if (stepRemaining <= 0 && activeStep) {
      stepRemaining = activeStep.seconds || 30;
    }
    stepRunning = true;
    guideTimerToggle.textContent = "Pause timer";
    stepTimerId = window.setInterval(() => {
      stepRemaining -= 1;
      renderStepTimerDisplay();
      if (stepRemaining <= 0) {
        stopStepTimer();
        const step = currentGuidedSteps[guideIndex];
        if (step && step.kind === "work" && step.round >= step.totalRounds) {
          markExerciseDone(step.exerciseIndex);
        }
        if (guideIndex < currentGuidedSteps.length - 1) {
          toast("Interval complete! Move to the next step when ready.");
        } else {
          toast("Guided session complete! Review and press Finish workout.");
        }
      }
    }, 1000);
  };
}
if (guideTimerReset) {
  guideTimerReset.onclick = () => {
    stopStepTimer();
    stepRemaining = currentGuidedSteps[guideIndex]?.seconds || 30;
    renderStepTimerDisplay();
  };
}

$("#makePlan").onclick = async () => {
  const button = $<HTMLButtonElement>("#makePlan");
  button.disabled = true;
  button.textContent = "Building your plan…";
  stopStepTimer();
  try {
    const queryParams = new URLSearchParams({
      minutes: String(mins),
      method: selectedMethod,
    });
    if (activeProfile) {
      queryParams.set("level", activeProfile.level);
      queryParams.set("age_group", activeProfile.age_group);
      queryParams.set("equipment", activeProfile.equipment || "none");
    } else {
      const formAge = $<HTMLSelectElement>("#age").value;
      const formLevel = $<HTMLSelectElement>("#level").value;
      const formEquip =
        $<HTMLInputElement>("#equip").value.trim() ||
        getSelectedChips("profEquipChips").join(", ") ||
        "none";
      if (formAge === "teen" || formAge === "adult") {
        queryParams.set("age_group", formAge);
      }
      queryParams.set("level", formLevel || "beginner");
      queryParams.set("equipment", formEquip);
    }
    const r = await api<{
      level: CloudProfile["level"];
      method: TrainingMethod;
      method_label?: string;
      minutes?: number;
      rounds?: number;
      planned_seconds?: number;
      estimated_calories_burned?: number;
      exercises: WorkoutExercise[];
      note: string;
    }>(`workout?${queryParams.toString()}`);
    currentPlan = r.exercises;
    currentGuidedSteps = buildGuidedSteps(r.exercises);
    currentPlanLevel = r.level || "beginner";
    currentPlanMethod = r.method || selectedMethod;
    const planBox = $("#plan");
    planBox.innerHTML = "";
    let activeBlock = "";
    r.exercises.forEach((x) => {
      if (x.block !== activeBlock) {
        planBox.append(el("h3", "plan-phase", x.block));
        activeBlock = x.block;
      }
      const l = el("label", "ex");
      const c = el("input");
      c.type = "checkbox";
      c.onchange = () => {
        l.classList.toggle("done", c.checked);
        updProgress();
      };
      const d = el("div", "ex-copy");
      d.append(
        el("b", null, x.name),
        el("div", "mut", x.sets),
        el("div", "mut", x.instructions)
      );
      l.append(c, d);
      planBox.append(l);
    });
    $("#guideCard").hidden = true;
    const burnEstimate =
      r.estimated_calories_burned ||
      estimateWorkoutBurn(currentPlanMethod, currentPlanLevel, mins, activeProfile?.age_group);
    const totalSec = guidedTotalSeconds(currentGuidedSteps);
    const totalMinsLabel = Math.max(1, Math.round(totalSec / 60));
    const roundCount = r.rounds || 1;
    const summaryEl = document.getElementById("planSummary");
    if (summaryEl) {
      summaryEl.textContent =
        `${r.method_label || TRAINING_METHOD_LABELS[currentPlanMethod]} · ${totalMinsLabel} min guided session (${formatMinutesSeconds(totalSec)} total across ${roundCount} main round${roundCount === 1 ? "" : "s"}) · Est. ~${burnEstimate} kcal burned`;
    }
    $("#planNote").textContent = `${r.note} Estimated effort: ~${burnEstimate} kcal burned.`;
    $("#planBox").hidden = false;
    updProgress();
  } catch (e) {
    toast(e instanceof Error ? e.message : "Could not build workout plan");
  } finally {
    button.disabled = false;
    button.textContent = "Make my plan";
  }
};

let restTimer: number | undefined;
$("#rest").onclick = () => {
  window.clearInterval(restTimer);
  let s = 30;
  const b = $("#rest");
  b.textContent = `Rest ${s} s`;
  restTimer = window.setInterval(() => {
    s--;
    b.textContent = s > 0 ? `Rest ${s} s` : "Rest 30 s";
    if (s <= 0) {
      window.clearInterval(restTimer);
      toast("Rest over. Next set!");
    }
  }, 1000);
};

$("#finish").onclick = async () => {
  const b = $<HTMLButtonElement>("#finish");
  b.disabled = true;
  stopStepTimer();
  const mainExercises = currentPlan
    .filter((ex) => ex.block !== "Warm-up" && ex.block !== "Cool-down")
    .map((ex) => ex.name);
  const completedExercises = (
    mainExercises.length ? mainExercises : currentPlan.map((ex) => ex.name)
  )
    .slice(0, 15)
    .map((n) => n.slice(0, 100));
  const burnEstimate = estimateWorkoutBurn(
    currentPlanMethod,
    currentPlanLevel,
    mins,
    activeProfile?.age_group
  );

  try {
    if (currentUser) {
      await addCloudWorkout(currentUser.uid, {
        day: localIsoDate(),
        minutes: mins,
        level: currentPlanLevel,
        method: currentPlanMethod,
        caloriesBurned: burnEstimate,
        exercises: completedExercises,
      });
    } else {
      await api("workout/done", "POST", {
        minutes: mins,
        level: currentPlanLevel,
        method: currentPlanMethod,
        caloriesBurned: burnEstimate,
        exercises: completedExercises,
      });
    }
    toast(`Workout saved (~${burnEstimate} kcal burned). Nice work!`);
    $("#planBox").hidden = true;
    $("#guideCard").hidden = true;
    await load();
  } catch (e) {
    toast(e instanceof Error ? e.message : "Could not save workout");
    updProgress();
  }
};

// Monthly History & Activity Calendar
function getAllMeals(): CloudMeal[] {
  return currentUser ? cloudMealsCache : guestMealsCache;
}

function getAllWorkouts(): CloudWorkout[] {
  return currentUser ? cloudWorkoutsCache : guestWorkoutsCache;
}

function shiftMonth(monthKey: string, delta: number): string {
  const [yStr, mStr] = monthKey.split("-");
  const d = new Date(Number(yStr), Number(mStr) - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function monthDisplayLabel(monthKey: string): string {
  const [yStr, mStr] = monthKey.split("-");
  const d = new Date(Number(yStr), Number(mStr) - 1, 1);
  return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

function daysInMonth(monthKey: string): number {
  const [yStr, mStr] = monthKey.split("-");
  return new Date(Number(yStr), Number(mStr), 0).getDate();
}

function firstWeekdayMondayIndex(monthKey: string): number {
  const [yStr, mStr] = monthKey.split("-");
  const jsDay = new Date(Number(yStr), Number(mStr) - 1, 1).getDay();
  return (jsDay + 6) % 7;
}

function targetWeeklyWorkouts(level: CloudProfile["level"] | undefined): number {
  if (level === "advanced") return 5;
  if (level === "intermediate") return 4;
  return 3;
}

function computeMonthlyStats(monthKey: string) {
  const meals = getAllMeals().filter((m) => m.day.startsWith(monthKey));
  const workouts = getAllWorkouts().filter((w) => w.day.startsWith(monthKey));

  const totalKcalEaten = Math.round(meals.reduce((acc, m) => acc + m.kcal, 0));
  const totalProtein = Math.round(meals.reduce((acc, m) => acc + m.protein, 0));
  const totalBurned = Math.round(workouts.reduce((acc, w) => acc + w.caloriesBurned, 0));
  const totalMinutes = Math.round(workouts.reduce((acc, w) => acc + w.minutes, 0));

  const mealDays = new Set(meals.map((m) => m.day));
  const workoutDays = new Set(workouts.map((w) => w.day));
  const activeDays = new Set([...mealDays, ...workoutDays]);

  const totalDays = daysInMonth(monthKey);
  const todayStr = localIsoDate();
  const currentMonthKey = todayStr.slice(0, 7);
  const elapsedDays =
    monthKey === currentMonthKey
      ? Math.max(1, new Date().getDate())
      : monthKey < currentMonthKey
        ? totalDays
        : 1;

  const weeklyTarget = targetWeeklyWorkouts(activeProfile?.level);
  const expectedActiveDays = Math.max(1, Math.round((elapsedDays / 7) * weeklyTarget));
  const consistencyScore = activeDays.size
    ? Math.min(100, Math.round((activeDays.size / expectedActiveDays) * 100))
    : 0;

  const avgProteinPerLoggedDay = mealDays.size
    ? Math.round(totalProtein / mealDays.size)
    : 0;

  const methodCounts = new Map<TrainingMethod, number>();
  workouts.forEach((w) => {
    methodCounts.set(w.method, (methodCounts.get(w.method) ?? 0) + 1);
  });
  let topMethod: TrainingMethod | null = null;
  let topCount = 0;
  for (const [m, c] of methodCounts.entries()) {
    if (c > topCount) {
      topMethod = m;
      topCount = c;
    }
  }

  return {
    meals,
    workouts,
    totalKcalEaten,
    totalProtein,
    totalBurned,
    totalMinutes,
    mealDaysCount: mealDays.size,
    workoutDaysCount: workoutDays.size,
    activeDaysCount: activeDays.size,
    weeklyTarget,
    consistencyScore,
    avgProteinPerLoggedDay,
    topMethod,
  };
}

function renderSelectedDayPanel(dayKey: string): void {
  const titleEl = document.getElementById("histDayTitle");
  const subEl = document.getElementById("histDaySub");
  const kcalInEl = document.getElementById("dayKcalIn");
  const proteinEl = document.getElementById("dayProtein");
  const kcalOutEl = document.getElementById("dayKcalOut");
  const balLabelEl = document.getElementById("dayBalanceLabel");
  const macroSplitEl = document.getElementById("dayMacroSplit");
  const guidanceEl = document.getElementById("dayGuidanceNote");
  const workoutsEl = document.getElementById("histDayWorkouts");
  const mealsEl = document.getElementById("histDayMeals");
  if (
    !titleEl ||
    !subEl ||
    !kcalInEl ||
    !proteinEl ||
    !kcalOutEl ||
    !balLabelEl ||
    !macroSplitEl ||
    !guidanceEl ||
    !workoutsEl ||
    !mealsEl
  ) {
    return;
  }

  const dayDate = new Date(dayKey + "T12:00:00");
  const formatted = dayDate.toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  titleEl.textContent = dayKey === localIsoDate() ? `${formatted} (Today)` : formatted;

  const dayMeals = getAllMeals().filter((m) => m.day === dayKey);
  const dayWorkouts = getAllWorkouts().filter((w) => w.day === dayKey);

  const kcalIn = Math.round(dayMeals.reduce((acc, m) => acc + m.kcal, 0));
  const protein = Math.round(dayMeals.reduce((acc, m) => acc + m.protein, 0));
  const carbs = Math.round(dayMeals.reduce((acc, m) => acc + m.carbs, 0));
  const fat = Math.round(dayMeals.reduce((acc, m) => acc + m.fat, 0));
  const kcalOut = Math.round(dayWorkouts.reduce((acc, w) => acc + w.caloriesBurned, 0));
  const totalMin = Math.round(dayWorkouts.reduce((acc, w) => acc + w.minutes, 0));

  subEl.textContent =
    dayMeals.length || dayWorkouts.length
      ? `${dayWorkouts.length} workout${dayWorkouts.length === 1 ? "" : "s"} (${totalMin} min) · ${dayMeals.length} meal item${dayMeals.length === 1 ? "" : "s"}`
      : "No meals or workouts logged on this date.";

  kcalInEl.textContent = `${kcalIn.toLocaleString()} kcal`;
  proteinEl.textContent = `${protein} g`;
  kcalOutEl.textContent = `${kcalOut.toLocaleString()} kcal`;
  balLabelEl.textContent = "Carbs / Fat";
  macroSplitEl.textContent = `${carbs}g / ${fat}g`;

  const isTeen = activeProfile?.age_group !== "adult";
  if (isTeen) {
    guidanceEl.textContent =
      dayMeals.length || dayWorkouts.length
        ? "Focus on colorful balanced meals, steady protein, hydration, and enjoyable movement."
        : "Rest days help recovery—enjoy balanced everyday meals when hungry.";
  } else if (dayMeals.length && dayWorkouts.length) {
    const net = kcalIn - kcalOut;
    guidanceEl.textContent = `Reference net balance (eaten minus workout burn): ${net.toLocaleString()} kcal. Protein made up ${
      kcalIn > 0 ? Math.round(((protein * 4) / kcalIn) * 100) : 0
    }% of logged food energy.`;
  } else if (dayWorkouts.length) {
    guidanceEl.textContent =
      "Workout logged—pair recovery with a protein-rich meal in the Meals tab.";
  } else if (dayMeals.length) {
    guidanceEl.textContent =
      "Meals recorded—even a short 10-minute mobility or circuit session counts toward consistency.";
  } else {
    guidanceEl.textContent = "";
  }

  workoutsEl.innerHTML = "";
  if (dayWorkouts.length) {
    dayWorkouts.forEach((w) => {
      const card = el("div", "wk-log-item");
      const top = el("div", "wk-log-top");
      top.append(
        el("b", null, TRAINING_METHOD_LABELS[w.method] || "Workout"),
        el("span", "mut tnum", `${w.minutes} min · ~${w.caloriesBurned} kcal burned`)
      );
      card.append(top);
      card.append(
        el(
          "div",
          "mut",
          `Level: ${w.level.charAt(0).toUpperCase() + w.level.slice(1)}`
        )
      );
      if (w.exercises && w.exercises.length) {
        card.append(el("p", "wk-log-ex", `Exercises: ${w.exercises.join(" · ")}`));
      }
      workoutsEl.append(card);
    });
  } else {
    workoutsEl.append(el("p", "mut", "No workouts recorded for this date."));
  }

  mealsEl.innerHTML = "";
  if (dayMeals.length) {
    ["Breakfast", "Lunch", "Dinner", "Snack"].forEach((slot) => {
      const group = dayMeals.filter((m) => (m.meal_type || "Snack") === slot);
      if (!group.length) return;
      const head = el("div", "meal-group-head");
      const slotKcal = Math.round(group.reduce((a, m) => a + m.kcal, 0));
      head.append(el("h4", "meal-group-title", slot), el("span", "mut tnum", `${slotKcal} kcal`));
      mealsEl.append(head);

      group.forEach((m) => {
        const row = el("div", "meal");
        const left = el("div", "meal-copy");
        left.append(el("b", null, m.name));
        left.append(
          el(
            "div",
            "mut tnum",
            `${m.portion} · P ${Math.round(m.protein)}g / C ${Math.round(m.carbs)}g / F ${Math.round(m.fat)}g`
          )
        );
        const right = el("div", "meal-right");
        right.append(el("b", "tnum", `${Math.round(m.kcal)} kcal`));
        if (dayKey === localIsoDate() || currentUser) {
          const rm = el("button", "btn ghost btn-xs", "Remove");
          rm.type = "button";
          rm.onclick = () => void handleRemoveMeal(m.id);
          right.append(rm);
        }
        row.append(left, right);
        mealsEl.append(row);
      });
    });
  } else {
    mealsEl.append(el("p", "mut", "No meals logged for this date."));
  }
}

function renderHistoryRecap(
  monthKey: string,
  stats: ReturnType<typeof computeMonthlyStats>
): void {
  const titleEl = document.getElementById("histRecapTitle");
  const gridEl = document.getElementById("histMonthRecap");
  if (!titleEl || !gridEl) return;

  const monthName = new Date(
    Number(monthKey.split("-")[0]),
    Number(monthKey.split("-")[1]) - 1,
    1
  ).toLocaleDateString(undefined, { month: "long" });
  const nameSuffix = activeProfile?.displayName
    ? `, ${firstName(activeProfile.displayName)}`
    : "";
  titleEl.textContent = `${monthName} Coaching Recap${nameSuffix}`;

  const goalLabel = activeProfile
    ? GOAL_LABELS[activeProfile.goal] || activeProfile.goal
    : "general fitness";
  const isTeen = activeProfile?.age_group !== "adult";

  const consistencyMsg = stats.activeDaysCount
    ? `You stayed active on ${stats.activeDaysCount} day${
        stats.activeDaysCount === 1 ? "" : "s"
      } (${stats.workoutDaysCount} training day${
        stats.workoutDaysCount === 1 ? "" : "s"
      }) toward your ${stats.weeklyTarget} days/week rhythm—a ${
        stats.consistencyScore
      }% consistency score with built-in rest recovery.`
    : `Log your first meal or workout in ${monthName} to unlock your weekly rhythm and consistency score.`;

  const proteinMsg = stats.mealDaysCount
    ? `You averaged ${stats.avgProteinPerLoggedDay}g protein across ${
        stats.mealDaysCount
      } logged day${stats.mealDaysCount === 1 ? "" : "s"} (${stats.totalKcalEaten.toLocaleString()} kcal total logged). ${
        isTeen
          ? "Pair protein-rich whole foods with colorful produce and grains at each meal."
          : activeProfile?.goal === "strength"
            ? "Spreading protein across breakfast, lunch, dinner, and snacks supports strength recovery."
            : "Keeping a steady protein source at each meal helps energy and satiety."
      }`
    : `No meals logged in ${monthName} yet. Visit the Meals tab to add quick-tap personalized meals.`;

  const methodText = stats.topMethod
    ? `Your most frequent style was ${TRAINING_METHOD_LABELS[stats.topMethod]}. `
    : "";
  const goalTip =
    activeProfile?.goal === "strength"
      ? "Mix 2–3 Strength & Resistance sessions with 1 Mobility session each week to progress safely."
      : activeProfile?.goal === "endurance"
        ? "Alternate HIIT Conditioning with Timed Circuits to grow stamina without burnout."
        : activeProfile?.goal === "mobility"
          ? "Combine regular Mobility & Core flows with brisk circuit days for full-body balance."
          : "Keep mixing steady movement sessions with balanced meals tailored to your schedule.";

  const guidanceMsg = `${methodText}For your ${goalLabel.toLowerCase()} goal: ${goalTip}`;

  gridEl.innerHTML = "";
  const cards: Array<[string, string]> = [
    ["Consistency & rhythm", consistencyMsg],
    ["Protein & fueling focus", proteinMsg],
    ["Goal-based next steps", guidanceMsg],
  ];
  cards.forEach(([heading, copy]) => {
    const box = el("div", "recap-item");
    box.append(el("h3", null, heading), el("p", null, copy));
    gridEl.append(box);
  });
}

function renderHistoryView(): void {
  const calEl = document.getElementById("histCalendar");
  if (!calEl) return;

  const stats = computeMonthlyStats(selectedHistoryMonth);
  const monthLabel = monthDisplayLabel(selectedHistoryMonth);
  const monthLabelEl = document.getElementById("histMonthLabel");
  if (monthLabelEl) monthLabelEl.textContent = monthLabel;

  const headingEl = document.getElementById("historyHeading");
  if (headingEl) {
    headingEl.textContent = activeProfile?.displayName
      ? `${firstName(activeProfile.displayName)}’s ${monthLabel} History`
      : `${monthLabel} Activity Calendar`;
  }

  const subEl = document.getElementById("historySub");
  if (subEl) {
    subEl.textContent = activeProfile
      ? `${GOAL_LABELS[activeProfile.goal] || activeProfile.goal} · ${
          activeProfile.level.charAt(0).toUpperCase() + activeProfile.level.slice(1)
        } · ${activeProfile.diet || "Balanced"}`
      : "Track every workout, meal, protein total, calories eaten, and estimated calories burned day by day.";
  }

  const consEl = document.getElementById("histConsistency");
  const consSubEl = document.getElementById("histConsistencySub");
  const wkEl = document.getElementById("histWorkouts");
  const minSubEl = document.getElementById("histMinutesSub");
  const proEl = document.getElementById("histProtein");
  const proSubEl = document.getElementById("histProteinSub");
  const burnEl = document.getElementById("histBurned");
  const eatSubEl = document.getElementById("histEatenSub");

  if (consEl) consEl.textContent = `${stats.consistencyScore}%`;
  if (consSubEl) {
    consSubEl.textContent = `${stats.activeDaysCount} active day${
      stats.activeDaysCount === 1 ? "" : "s"
    } · target ${stats.weeklyTarget}/wk`;
  }
  if (wkEl) wkEl.textContent = String(stats.workouts.length);
  if (minSubEl) minSubEl.textContent = `${stats.totalMinutes} active min`;
  if (proEl) proEl.textContent = `${stats.avgProteinPerLoggedDay} g`;
  if (proSubEl) {
    proSubEl.textContent = `across ${stats.mealDaysCount} logged day${
      stats.mealDaysCount === 1 ? "" : "s"
    }`;
  }
  if (burnEl) burnEl.textContent = `${stats.totalBurned.toLocaleString()} kcal`;
  if (eatSubEl) {
    eatSubEl.textContent = `${stats.totalKcalEaten.toLocaleString()} kcal logged eaten`;
  }

  const mealsByDay = new Map<string, { count: number; kcal: number; protein: number }>();
  for (const m of stats.meals) {
    const cur = mealsByDay.get(m.day) ?? { count: 0, kcal: 0, protein: 0 };
    cur.count += 1;
    cur.kcal += m.kcal;
    cur.protein += m.protein;
    mealsByDay.set(m.day, cur);
  }
  const workoutsByDay = new Map<string, { count: number; burned: number }>();
  for (const w of stats.workouts) {
    const cur = workoutsByDay.get(w.day) ?? { count: 0, burned: 0 };
    cur.count += 1;
    cur.burned += w.caloriesBurned;
    workoutsByDay.set(w.day, cur);
  }

  calEl.innerHTML = "";
  const leadingBlanks = firstWeekdayMondayIndex(selectedHistoryMonth);
  for (let i = 0; i < leadingBlanks; i++) {
    calEl.append(el("div", "cal-empty"));
  }

  const totalDays = daysInMonth(selectedHistoryMonth);
  const todayStr = localIsoDate();
  if (!selectedHistoryDay.startsWith(selectedHistoryMonth)) {
    selectedHistoryDay =
      todayStr.startsWith(selectedHistoryMonth) ? todayStr : `${selectedHistoryMonth}-01`;
  }

  for (let d = 1; d <= totalDays; d++) {
    const dayKey = `${selectedHistoryMonth}-${String(d).padStart(2, "0")}`;
    const mInfo = mealsByDay.get(dayKey);
    const wInfo = workoutsByDay.get(dayKey);
    const isToday = dayKey === todayStr;
    const isSelected = dayKey === selectedHistoryDay;

    const btn = el(
      "button",
      "cal-day" +
        (wInfo ? " has-wk" : "") +
        (mInfo ? " has-meal" : "") +
        (isToday ? " is-today" : "")
    );
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(isSelected));
    btn.setAttribute(
      "aria-label",
      `${dayKey}: ${wInfo ? `${wInfo.count} workout, ${Math.round(wInfo.burned)} kcal burned` : "0 workouts"}, ${
        mInfo
          ? `${Math.round(mInfo.kcal)} kcal eaten, ${Math.round(mInfo.protein)}g protein`
          : "0 meals logged"
      }`
    );

    const top = el("div", "cal-top");
    top.append(el("span", "cal-num", d));
    if (isToday) top.append(el("span", "cal-today-txt", "Today"));
    btn.append(top);

    const marks = el("div", "cal-marks");
    if (wInfo) {
      marks.append(
        el("span", "cal-wk-tag", `${wInfo.count} wk · ${Math.round(wInfo.burned)} out`)
      );
    }
    if (mInfo) {
      marks.append(
        el("span", "cal-meal-tag", `${Math.round(mInfo.kcal)} in · ${Math.round(mInfo.protein)}g P`)
      );
    }
    if (!wInfo && !mInfo) {
      marks.append(el("span", "cal-none", "—"));
    }
    btn.append(marks);
    btn.onclick = () => {
      selectedHistoryDay = dayKey;
      renderHistoryView();
    };
    calEl.append(btn);
  }

  renderSelectedDayPanel(selectedHistoryDay);
  renderHistoryRecap(selectedHistoryMonth, stats);
}

const histPrevBtn = document.getElementById("histPrev");
const histNextBtn = document.getElementById("histNext");
const histTodayBtn = document.getElementById("histToday");
const histAddWorkoutBtn = document.getElementById("histAddWorkoutBtn");
const histAddMealBtn = document.getElementById("histAddMealBtn");
const histAskCoachBtn = document.getElementById("histAskCoachBtn");

if (histPrevBtn) {
  histPrevBtn.onclick = () => {
    selectedHistoryMonth = shiftMonth(selectedHistoryMonth, -1);
    renderHistoryView();
  };
}
if (histNextBtn) {
  histNextBtn.onclick = () => {
    selectedHistoryMonth = shiftMonth(selectedHistoryMonth, 1);
    renderHistoryView();
  };
}
if (histTodayBtn) {
  histTodayBtn.onclick = () => {
    const today = localIsoDate();
    selectedHistoryMonth = today.slice(0, 7);
    selectedHistoryDay = today;
    renderHistoryView();
  };
}
if (histAddWorkoutBtn) histAddWorkoutBtn.onclick = () => show("train");
if (histAddMealBtn) histAddMealBtn.onclick = () => show("meals");
if (histAskCoachBtn) {
  histAskCoachBtn.onclick = () => {
    const stats = computeMonthlyStats(selectedHistoryMonth);
    const label = monthDisplayLabel(selectedHistoryMonth);
    show("coach");
    const prompt = `Review my ${label} summary (${stats.workouts.length} workouts, ~${stats.totalBurned} kcal burned, ${stats.avgProteinPerLoggedDay}g avg daily protein) and suggest focus steps for next month.`;
    void ask(prompt);
  };
}

// AI Coach with full personalized context
function renderCoachContextAndPrompts(): void {
  const ctxLine = document.getElementById("coachContextLine");
  const promptsBox = $("#prompts");
  const introBub = document.getElementById("coachIntro");

  if (introBub) {
    introBub.textContent = activeProfile
      ? `Hi ${firstName(activeProfile.displayName) || "there"}! I’m tuned into your ${
          GOAL_LABELS[activeProfile.goal] || activeProfile.goal
        } goal, ${activeProfile.level} level, and ${
          activeProfile.equipment || "bodyweight"
        } setup. Ask me anything about training or everyday nutrition.`
      : "Hi! Ask me about your meals, workouts, or healthy habits. I give general guidance, not medical advice.";
  }

  if (ctxLine) {
    ctxLine.textContent = activeProfile
      ? `Context shared with Coach: ${activeProfile.displayName} · ${
          GOAL_LABELS[activeProfile.goal] || activeProfile.goal
        } · ${activeProfile.level} · ${activeProfile.equipment || "Bodyweight"} · ${
          activeProfile.diet || "Balanced"
        } · ${lastDashboard.totals.kcal} kcal logged today`
      : `Context shared with Coach: ${lastDashboard.totals.kcal} kcal logged today · ${lastDashboard.workouts_this_week} workouts this week`;
  }

  promptsBox.innerHTML = "";
  const dynamicPrompts = activeProfile
    ? [
        `How should I structure a ${activeProfile.level} session using ${
          activeProfile.equipment || "just bodyweight"
        }?`,
        `Suggest a ${activeProfile.diet || "balanced"} meal idea for my ${
          GOAL_LABELS[activeProfile.goal] || activeProfile.goal
        } goal`,
        "How do my logged meals and workouts look today?",
      ]
    : [
        "What should I eat after a workout?",
        "Give me a 5-minute stretch routine",
        "How can I include a variety of everyday foods?",
      ];

  dynamicPrompts.forEach((t) => {
    const b = el("button", "chip", t);
    b.type = "button";
    b.onclick = () => void ask(t);
    promptsBox.append(b);
  });
}

function say(text: string, cls: string): HTMLDivElement {
  const b = el("div", "bub " + cls, text);
  $("#chat").append(b);
  b.scrollIntoView({ block: "end" });
  return b;
}

let lastQuestion = "";
async function ask(rawQ: string): Promise<void> {
  const q = rawQ.trim();
  if (!q || $<HTMLButtonElement>("#ask").disabled) return;
  lastQuestion = q;
  say(q, "me");
  $<HTMLInputElement>("#q").value = "";
  const w = say("Thinking…", "ai");
  const button = $<HTMLButtonElement>("#ask");
  button.disabled = true;
  button.textContent = "Thinking…";
  try {
    const allWorkouts = getAllWorkouts();
    const recentMethods = allWorkouts.slice(-5).map((wk) => wk.method);
    const currentMonthKey = localIsoDate().slice(0, 7);
    const monthStats = computeMonthlyStats(currentMonthKey);
    const res = await api<{ answer: string }>("coach", "POST", {
      question: q,
      profile: activeProfile,
      totals: lastDashboard.totals,
      meals: lastDashboard.meals,
      workouts_this_week: lastDashboard.workouts_this_week,
      recent_methods: recentMethods,
      monthly_workouts: monthStats.workouts.length,
      monthly_kcal_burned: monthStats.totalBurned,
    });
    w.textContent = res.answer;
    await load();
  } catch (e) {
    w.textContent = (e instanceof Error ? e.message : "Error") + " ";
    const retry = el("button", "chip", "Try again");
    retry.type = "button";
    retry.onclick = () => {
      retry.remove();
      w.remove();
      void ask(lastQuestion);
    };
    w.append(retry);
  } finally {
    button.disabled = false;
    button.textContent = "Ask";
  }
}

$("#ask").onclick = () => void ask($<HTMLInputElement>("#q").value);
$<HTMLInputElement>("#q").onkeydown = (e) => {
  if (e.key === "Enter") $("#ask").click();
};

// Data export & Account/Logout controls
function buildWorkoutDays(
  workouts: CloudWorkout[]
): Array<{ day: string; sessions: number; minutes: number; caloriesBurned: number }> {
  const map = new Map<
    string,
    { day: string; sessions: number; minutes: number; caloriesBurned: number }
  >();
  for (const w of workouts) {
    const cur = map.get(w.day) ?? {
      day: w.day,
      sessions: 0,
      minutes: 0,
      caloriesBurned: 0,
    };
    cur.sessions += 1;
    cur.minutes += w.minutes;
    cur.caloriesBurned += w.caloriesBurned;
    map.set(w.day, cur);
  }
  return Array.from(map.values()).sort((a, b) => b.day.localeCompare(a.day));
}

$("#exp").onclick = async () => {
  const button = $<HTMLButtonElement>("#exp");
  button.disabled = true;
  try {
    const payload = currentUser
      ? {
          profiles: activeProfile ? [activeProfile] : [],
          food: cloudMealsCache,
          workouts: cloudWorkoutsCache,
        }
      : await api("export");
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = el("a");
    a.href = url;
    a.download = "fitai-data.json";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("JSON backup downloaded");
  } catch (e) {
    toast(e instanceof Error ? e.message : "Could not download backup");
  } finally {
    button.disabled = false;
  }
};

$("#pdf").onclick = async () => {
  const button = $<HTMLButtonElement>("#pdf");
  button.disabled = true;
  button.textContent = "Preparing PDF…";
  try {
    let response: globalThis.Response;
    if (currentUser) {
      response = await fetch("/api/export/pdf", {
        method: "POST",
        headers: {
          "X-User-Id": activeActorUid(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          profile: activeProfile,
          foods: cloudMealsCache,
          workoutDays: buildWorkoutDays(cloudWorkoutsCache),
        }),
      });
    } else {
      response = await fetch("/api/export/pdf", {
        headers: { "X-User-Id": activeActorUid() },
      });
    }
    if (!response.ok) {
      let data: { detail?: string } = {};
      try {
        data = (await response.json()) as { detail?: string };
      } catch {
        // ignore parse failure
      }
      throw new Error(data.detail || "Could not create the PDF report");
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = el("a");
    a.href = url;
    a.download = "fitai-report.pdf";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast("Formatted PDF report downloaded");
  } catch (e) {
    toast(e instanceof Error ? e.message : "Could not create PDF");
  } finally {
    button.disabled = false;
    button.textContent = "Download formatted PDF";
  }
};

function renderAccountCard(): void {
  const summaryEl = document.getElementById("accountSummary");
  const actionBtn = document.getElementById("accountActionBtn") as HTMLButtonElement | null;
  if (!summaryEl || !actionBtn) return;

  if (currentUser) {
    const profileLine = activeProfile
      ? `${activeProfile.displayName} · ${GOAL_LABELS[activeProfile.goal] || activeProfile.goal} · ${activeProfile.level}`
      : currentUser.displayName || "Signed in with Google";
    summaryEl.textContent = `Signed in as ${profileLine}. Logging out ends your session on this device while keeping your data safely saved in your Google account.`;
    actionBtn.textContent = "Log out";
    actionBtn.className = "btn ghost";
    actionBtn.onclick = async () => {
      try {
        await signOutUser();
        toast("Logged out");
      } catch (e) {
        toast(e instanceof Error ? e.message : "Could not log out");
      }
    };
  } else {
    summaryEl.textContent =
      "You are currently browsing as a guest. Sign in with Google to register your profile and sync your FitAI progress.";
    actionBtn.textContent = "Sign in with Google";
    actionBtn.className = "btn";
    actionBtn.onclick = () => void handleGoogleSignIn();
  }
}

// Header Google Sign-In UI
function renderAuthBar(): void {
  const box = document.getElementById("authBox");
  if (!box) return;
  box.innerHTML = "";

  if (!authReady) {
    box.append(el("span", "mut", "Loading…"));
    return;
  }

  if (currentUser) {
    const userWrap = el("div", "auth-user");
    if (currentUser.photoURL) {
      const img = el("img", "auth-avatar");
      img.src = currentUser.photoURL;
      img.alt = activeProfile?.displayName || currentUser.displayName || "Profile";
      img.referrerPolicy = "no-referrer";
      userWrap.append(img);
    }
    const label = el(
      "span",
      "auth-name",
      activeProfile?.displayName || currentUser.displayName || "Account"
    );
    const outBtn = el("button", "btn ghost btn-sm", "Log out");
    outBtn.type = "button";
    outBtn.onclick = async () => {
      try {
        await signOutUser();
        toast("Logged out");
      } catch (e) {
        toast(e instanceof Error ? e.message : "Log out failed");
      }
    };
    userWrap.append(label, outBtn);
    box.append(userWrap);
  } else {
    const signInBtn = el("button", "btn btn-google");
    signInBtn.type = "button";
    signInBtn.innerHTML =
      '<svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.35 11.1h-9.17v2.98h5.27c-.23 1.46-1.71 4.29-5.27 4.29-3.17 0-5.76-2.63-5.76-5.87s2.59-5.87 5.76-5.87c1.81 0 3.02.77 3.71 1.43l2.53-2.44C16.8 4.11 14.69 3.2 12.18 3.2 7.21 3.2 3.18 7.23 3.18 12.2s4.03 9 9 9c5.19 0 8.64-3.65 8.64-8.79 0-.59-.06-1.04-.14-1.31Z"/></svg><span>Sign in with Google</span>';
    signInBtn.onclick = () => void handleGoogleSignIn();
    box.append(signInBtn);
  }
}

async function handleGoogleSignIn(): Promise<void> {
  const statusEl = document.getElementById("authStatusMsg");
  if (statusEl) {
    statusEl.hidden = true;
    statusEl.textContent = "";
  }
  try {
    await signInWithGoogle();
  } catch (e) {
    const raw = e instanceof Error ? e.message : "Google Sign-In failed";
    let friendly = raw;
    if (raw.includes("popup-closed-by-user") || raw.includes("cancelled-popup-request")) {
      return;
    } else if (raw.includes("popup-blocked")) {
      friendly =
        "Your browser blocked the Google sign-in popup. Allow popups for this site or open the app directly in a new tab.";
    } else if (raw.includes("unauthorized-domain")) {
      friendly = `Domain "${window.location.hostname}" is not authorized in Firebase Auth. Add it under Firebase Console → Authentication → Settings → Authorized domains.`;
    } else if (raw.includes("network-request-failed")) {
      friendly = "Network error while signing in with Google. Check your connection and try again.";
    }
    if (statusEl) {
      statusEl.textContent = friendly;
      statusEl.hidden = false;
    }
    toast(friendly);
  }
}

const guestSignInBtn = document.getElementById("guestSignInBtn");
if (guestSignInBtn) {
  guestSignInBtn.onclick = () => void handleGoogleSignIn();
}

subscribeAuth((user) => {
  currentUser = user;
  authReady = true;
  renderAuthBar();
  renderAccountCard();
  syncViewVisibility();
  void (async () => {
    await initProfile();
    await load();
  })();
});

window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  renderDashboard();
});

initChipSelector("regEquipChips", EQUIPMENT_PRESETS, true);
initChipSelector("regDietChips", DIET_PRESETS, false);
initChipSelector("profEquipChips", EQUIPMENT_PRESETS, true);
initChipSelector("profDietChips", DIET_PRESETS, false);
renderMethodSelector();
renderAuthBar();
renderAccountCard();
void initFoodCatalog();
show(location.hash.slice(1) || "today");
