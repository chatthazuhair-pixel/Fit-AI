import { initializeApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  type User,
} from "firebase/auth";
import {
  getFirestore,
  doc,
  getDocFromServer,
  getDoc,
  setDoc,
  addDoc,
  deleteDoc,
  getDocs,
  collection,
  query,
  where,
  limit,
  serverTimestamp,
} from "firebase/firestore";
import firebaseConfig from "../../firebase-applet-config.json" with { type: "json" };
import {
  estimateWorkoutBurn,
  normalizeLevel,
  normalizeMethod,
  type TrainingMethod,
} from "../workoutMetrics.js";

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
  }
}
void testConnection();

export type { TrainingMethod };

export interface CloudProfile {
  displayName: string;
  age_group: "teen" | "adult";
  goal: string;
  level: "beginner" | "intermediate" | "advanced";
  equipment: string;
  diet: string;
}

export interface CloudMeal {
  id: string;
  day: string;
  foodId: string;
  name: string;
  meal_type: "Breakfast" | "Lunch" | "Dinner" | "Snack";
  portion: string;
  grams: number;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

export interface CloudWorkout {
  id: string;
  day: string;
  minutes: number;
  level: "beginner" | "intermediate" | "advanced";
  method: TrainingMethod;
  caloriesBurned: number;
  exercises: string[];
}

export async function signInWithGoogle(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signOutUser(): Promise<void> {
  await signOut(auth);
}

export function subscribeAuth(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

export async function fetchCloudProfile(uid: string): Promise<CloudProfile | null> {
  const path = `users/${uid}/profile/main`;
  try {
    const snap = await getDoc(doc(db, "users", uid, "profile", "main"));
    if (!snap.exists()) return null;
    const d = snap.data();
    return {
      displayName: String(
        d.displayName || auth.currentUser?.displayName || "Athlete"
      ).slice(0, 60),
      age_group: d.age_group === "teen" ? "teen" : "adult",
      goal: String(d.goal ?? "general_fitness"),
      level:
        d.level === "intermediate" || d.level === "advanced" ? d.level : "beginner",
      equipment: String(d.equipment ?? "None"),
      diet: String(d.diet ?? "Balanced"),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveCloudProfile(uid: string, profile: CloudProfile): Promise<void> {
  const path = `users/${uid}/profile/main`;
  try {
    const cleanName =
      profile.displayName.trim().slice(0, 60) ||
      auth.currentUser?.displayName?.slice(0, 60) ||
      "Athlete";
    await setDoc(doc(db, "users", uid, "profile", "main"), {
      ownerId: uid,
      displayName: cleanName,
      age_group: profile.age_group,
      goal: profile.goal.slice(0, 30) || "general_fitness",
      level: profile.level,
      equipment: profile.equipment.slice(0, 120),
      diet: profile.diet.slice(0, 80),
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function fetchCloudMeals(uid: string): Promise<CloudMeal[]> {
  const path = `users/${uid}/meals`;
  try {
    const q = query(
      collection(db, "users", uid, "meals"),
      where("ownerId", "==", uid),
      limit(500)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        day: String(data.day ?? ""),
        foodId: String(data.foodId ?? ""),
        name: String(data.name ?? ""),
        meal_type: (data.meal_type as CloudMeal["meal_type"]) || "Snack",
        portion: String(data.portion ?? "Standard serving"),
        grams: Number(data.grams ?? 0),
        kcal: Number(data.kcal ?? 0),
        protein: Number(data.protein ?? 0),
        carbs: Number(data.carbs ?? 0),
        fat: Number(data.fat ?? 0),
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function addCloudMeal(
  uid: string,
  meal: Omit<CloudMeal, "id">
): Promise<CloudMeal> {
  const path = `users/${uid}/meals`;
  try {
    const payload = {
      ownerId: uid,
      day: meal.day.slice(0, 10),
      foodId: meal.foodId.slice(0, 64),
      name: meal.name.slice(0, 120),
      meal_type: meal.meal_type,
      portion: meal.portion.slice(0, 120),
      grams: meal.grams,
      kcal: meal.kcal,
      protein: meal.protein,
      carbs: meal.carbs,
      fat: meal.fat,
      createdAt: serverTimestamp(),
    };
    const ref = await addDoc(collection(db, "users", uid, "meals"), payload);
    return { id: ref.id, ...meal };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}

export async function deleteCloudMeal(uid: string, mealId: string): Promise<void> {
  const path = `users/${uid}/meals/${mealId}`;
  try {
    await deleteDoc(doc(db, "users", uid, "meals", mealId));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function fetchCloudWorkouts(
  uid: string,
  ageGroup?: "teen" | "adult" | null
): Promise<CloudWorkout[]> {
  const path = `users/${uid}/workouts`;
  try {
    const q = query(
      collection(db, "users", uid, "workouts"),
      where("ownerId", "==", uid),
      limit(500)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      const method = normalizeMethod(data.method);
      const level = normalizeLevel(data.level);
      const minutes = Math.max(5, Math.min(45, Math.round(Number(data.minutes ?? 10) || 10)));
      const rawBurn = Number(data.caloriesBurned);
      const caloriesBurned =
        Number.isFinite(rawBurn) && rawBurn >= 1 && rawBurn <= 2000
          ? Math.round(rawBurn)
          : estimateWorkoutBurn(method, level, minutes, ageGroup);
      const exercises = Array.isArray(data.exercises)
        ? data.exercises
            .slice(0, 15)
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
            .map((x) => x.trim().slice(0, 100))
        : [];
      return {
        id: d.id,
        day: String(data.day ?? ""),
        minutes,
        level,
        method,
        caloriesBurned,
        exercises,
      };
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, path);
  }
}

export async function addCloudWorkout(
  uid: string,
  workout: Omit<CloudWorkout, "id">
): Promise<CloudWorkout> {
  const path = `users/${uid}/workouts`;
  const minutes = Math.max(5, Math.min(45, Math.round(workout.minutes || 10)));
  const level = normalizeLevel(workout.level);
  const method = normalizeMethod(workout.method);
  const caloriesBurned = Math.max(
    1,
    Math.min(2000, Math.round(workout.caloriesBurned || estimateWorkoutBurn(method, level, minutes, "adult")))
  );
  const exercises = Array.isArray(workout.exercises)
    ? workout.exercises
        .slice(0, 15)
        .map((x) => String(x).trim().slice(0, 100))
        .filter(Boolean)
    : [];

  try {
    const ref = await addDoc(collection(db, "users", uid, "workouts"), {
      ownerId: uid,
      day: workout.day.slice(0, 10),
      minutes,
      level,
      method,
      caloriesBurned,
      exercises,
      createdAt: serverTimestamp(),
    });
    return {
      id: ref.id,
      day: workout.day.slice(0, 10),
      minutes,
      level,
      method,
      caloriesBurned,
      exercises,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, path);
  }
}
