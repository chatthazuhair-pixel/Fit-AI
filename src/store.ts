export interface ProfileRecord {
  uid: string;
  displayName?: string;
  age_group: "teen" | "adult";
  goal: string;
  level: string;
  equipment: string;
  diet: string;
}

export interface FoodRecord {
  id: number;
  uid: string;
  day: string;
  name: string;
  grams: number;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
  meal_type: string;
  portion: string;
}

export interface WorkoutRecord {
  id: number;
  uid: string;
  day: string;
  minutes: number;
  level: "beginner" | "intermediate" | "advanced";
  method: "circuit" | "strength" | "hiit" | "mobility" | "emom";
  caloriesBurned: number;
  exercises: string[];
}

export interface WorkoutDaySummary {
  day: string;
  sessions: number;
  minutes: number;
  caloriesBurned: number;
}

export interface AiUsageRecord {
  uid: string;
  day: string;
  n: number;
}

export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function daysAgoIso(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

// In-memory store (replaces SQLite for container compatibility; data resets on restart).
const profiles = new Map<string, ProfileRecord>();
let foods: FoodRecord[] = [];
let workouts: WorkoutRecord[] = [];
const aiUsage = new Map<string, AiUsageRecord>();
let nextFoodId = 1;
let nextWorkoutId = 1;

function usageKey(uid: string, day: string): string {
  return `${uid}::${day}`;
}

export function cleanupOldData(retentionDays: number): void {
  const cutoff = daysAgoIso(retentionDays);
  foods = foods.filter((f) => f.day >= cutoff);
  workouts = workouts.filter((w) => w.day >= cutoff);
  for (const [key, val] of aiUsage.entries()) {
    if (val.day < cutoff) {
      aiUsage.delete(key);
    }
  }
}

export const store = {
  getProfile(uid: string): ProfileRecord | undefined {
    return profiles.get(uid);
  },

  saveProfile(profile: ProfileRecord): void {
    profiles.set(uidKey(profile.uid), profile);
  },

  addFood(entry: Omit<FoodRecord, "id">): FoodRecord {
    const rec: FoodRecord = { id: nextFoodId++, ...entry };
    foods.push(rec);
    return rec;
  },

  getFoodsForDay(uid: string, day: string): FoodRecord[] {
    return foods.filter((f) => f.uid === uid && f.day === day);
  },

  deleteFood(uid: string, id: number): boolean {
    const idx = foods.findIndex((f) => f.uid === uid && f.id === id);
    if (idx === -1) return false;
    foods.splice(idx, 1);
    return true;
  },

  getAllFoodsForUser(uid: string): FoodRecord[] {
    return foods
      .filter((f) => f.uid === uid)
      .sort((a, b) => {
        if (a.day !== b.day) return b.day.localeCompare(a.day);
        return a.id - b.id;
      });
  },

  getWeeklyKcal(uid: string, sinceDay: string): { day: string; kcal: number }[] {
    const byDay = new Map<string, number>();
    for (const f of foods) {
      if (f.uid === uid && f.day >= sinceDay) {
        byDay.set(f.day, (byDay.get(f.day) ?? 0) + f.kcal);
      }
    }
    return Array.from(byDay.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([day, kcal]) => ({ day, kcal: Math.round(kcal) }));
  },

  addWorkout(entry: Omit<WorkoutRecord, "id">): WorkoutRecord {
    const rec: WorkoutRecord = { id: nextWorkoutId++, ...entry };
    workouts.push(rec);
    return rec;
  },

  countWorkoutsSince(uid: string, sinceDay: string): number {
    return workouts.filter((w) => w.uid === uid && w.day >= sinceDay).length;
  },

  getAllWorkoutsForUser(uid: string): WorkoutRecord[] {
    return workouts
      .filter((w) => w.uid === uid)
      .sort((a, b) => {
        if (a.day !== b.day) return b.day.localeCompare(a.day);
        return a.id - b.id;
      });
  },

  getWorkoutSessionsByDay(uid: string): WorkoutDaySummary[] {
    const map = new Map<string, WorkoutDaySummary>();
    for (const w of workouts) {
      if (w.uid === uid) {
        const cur = map.get(w.day) ?? { day: w.day, sessions: 0, minutes: 0, caloriesBurned: 0 };
        cur.sessions += 1;
        cur.minutes += w.minutes;
        cur.caloriesBurned += w.caloriesBurned;
        map.set(w.day, cur);
      }
    }
    return Array.from(map.values()).sort((a, b) => b.day.localeCompare(a.day));
  },

  getAiUsageToday(uid: string, day: string): { mine: number; total: number } {
    let total = 0;
    for (const rec of aiUsage.values()) {
      if (rec.day === day) total += rec.n;
    }
    const mine = aiUsage.get(usageKey(uid, day))?.n ?? 0;
    return { mine, total };
  },

  incrementAiUsage(uid: string, day: string): void {
    const key = usageKey(uid, day);
    const existing = aiUsage.get(key);
    if (existing) {
      existing.n += 1;
    } else {
      aiUsage.set(key, { uid, day, n: 1 });
    }
  },

  deleteAllUserData(uid: string): void {
    profiles.delete(uid);
    foods = foods.filter((f) => f.uid !== uid);
    workouts = workouts.filter((w) => w.uid !== uid);
    for (const [key, rec] of aiUsage.entries()) {
      if (rec.uid === uid) aiUsage.delete(key);
    }
  },
};

function uidKey(uid: string): string {
  return uid;
}
