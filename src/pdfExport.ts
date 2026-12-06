import PDFDocument from "pdfkit";
import type { FoodRecord, ProfileRecord, WorkoutDaySummary } from "./store.js";

function cleanText(value: string | undefined | null): string {
  return String(value ?? "")
    .replace(/½/g, "1/2")
    .replace(/¼/g, "1/4")
    .replace(/¾/g, "3/4")
    .replace(/[–—]/g, "-")
    .replace(/×/g, "x")
    .replace(/·/g, "-")
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/…/g, "...")
    .replace(/[^\x20-\x7E]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export async function generatePdfReport(params: {
  profile: ProfileRecord | undefined;
  foods: FoodRecord[];
  workoutDays: WorkoutDaySummary[];
}): Promise<Buffer> {
  const { profile, foods, workoutDays } = params;

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: "A4",
      margins: { top: 48, bottom: 52, left: 45, right: 45 },
      bufferPages: true,
      info: {
        Title: "FitAI Personal Activity Report",
        Author: "FitAI",
      },
    });

    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const navy = "#10243A";
    const blue = "#2B59FF";
    const pale = "#EEF3FA";
    const line = "#D9E2EF";
    const muted = "#5A6B7F";
    const body = "#26384B";
    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const left = doc.page.margins.left;

    const nowStr = new Date().toLocaleString("en-GB", {
      day: "2-digit",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });

    doc.fillColor(navy).font("Helvetica-Bold").fontSize(22).text("FitAI", left);
    doc.fillColor(navy).font("Helvetica-Bold").fontSize(13).text("Personal nutrition and activity report", left);
    doc
      .fillColor(muted)
      .font("Helvetica")
      .fontSize(9)
      .text(
        `Generated ${cleanText(nowStr)} - A private export for the browser profile requesting this report.`,
        left
      );
    doc.moveDown(0.8);

    // Summary boxes
    const totalSessions = workoutDays.reduce((acc, row) => acc + row.sessions, 0);
    const totalBurned = workoutDays.reduce((acc, row) => acc + (row.caloriesBurned || 0), 0);
    const colW = pageWidth / 4;
    const summaryY = doc.y;
    const summaryHeaders = ["FOOD ENTRIES", "WORKOUTS", "EST. KCAL BURNED", "PROFILE"];
    const summaryVals = [
      String(foods.length),
      String(totalSessions),
      `${Math.round(totalBurned)}`,
      profile ? "Set up" : "Not set up",
    ];

    for (let i = 0; i < 4; i++) {
      const x = left + i * colW;
      doc.rect(x, summaryY, colW, 22).fill(navy);
      doc
        .fillColor("#FFFFFF")
        .font("Helvetica-Bold")
        .fontSize(7.5)
        .text(summaryHeaders[i], x, summaryY + 7, { width: colW, align: "center" });

      doc.rect(x, summaryY + 22, colW, 28).fill(pale);
      doc
        .fillColor(navy)
        .font("Helvetica-Bold")
        .fontSize(13)
        .text(summaryVals[i], x, summaryY + 29, { width: colW, align: "center" });
    }
    doc.rect(left, summaryY, pageWidth, 50).strokeColor(line).lineWidth(0.5).stroke();
    doc.y = summaryY + 62;

    const ensureSpace = (needed: number) => {
      if (doc.y + needed > doc.page.height - doc.page.margins.bottom) {
        doc.addPage();
      }
    };

    // Profile section
    doc.fillColor(navy).font("Helvetica-Bold").fontSize(12).text("Profile", left);
    doc.moveDown(0.35);

    if (profile) {
      const profileRows: [string, string][] = [
        ...(profile.displayName ? ([["Name", cleanText(profile.displayName)]] as [string, string][]) : []),
        ["Age group", cleanText(profile.age_group || "Not specified")],
        ["Goal", cleanText(profile.goal || "Not specified")],
        ["Experience", cleanText(profile.level || "Not specified")],
        ["Equipment", cleanText(profile.equipment || "Not specified")],
        ["Food preferences", cleanText(profile.diet || "Not specified")],
      ];
      const labelW = 120;
      const valW = pageWidth - labelW;
      for (const [k, v] of profileRows) {
        ensureSpace(22);
        const y = doc.y;
        const rowH = Math.max(20, doc.heightOfString(v, { width: valW - 12 }) + 10);
        doc.rect(left, y, labelW, rowH).fill(pale);
        doc.rect(left + labelW, y, valW, rowH).fill("#FFFFFF");
        doc.rect(left, y, pageWidth, rowH).strokeColor(line).lineWidth(0.4).stroke();
        doc.moveTo(left + labelW, y).lineTo(left + labelW, y + rowH).stroke();

        doc.fillColor(navy).font("Helvetica-Bold").fontSize(8.5).text(k, left + 6, y + 6, { width: labelW - 12 });
        doc.fillColor(navy).font("Helvetica").fontSize(8.5).text(v, left + labelW + 6, y + 6, { width: valW - 12 });
        doc.y = y + rowH;
      }
    } else {
      doc
        .fillColor(body)
        .font("Helvetica")
        .fontSize(9)
        .text("No profile has been saved in this browser profile.", left);
    }

    doc.moveDown(0.9);
    ensureSpace(40);

    // Food diary section
    doc.fillColor(navy).font("Helvetica-Bold").fontSize(12).text("Food diary", left);
    doc.moveDown(0.35);

    if (foods.length > 0) {
      const cols = [68, 65, 145, 115, 50, pageWidth - (68 + 65 + 145 + 115 + 50)];
      const headers = ["Date", "Meal", "Food", "Portion", "Protein", "Energy*"];

      const drawFoodHeader = () => {
        const hy = doc.y;
        doc.rect(left, hy, pageWidth, 20).fill(blue);
        let cx = left;
        doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(8);
        headers.forEach((h, idx) => {
          doc.text(h, cx + 5, hy + 6, {
            width: cols[idx] - 10,
            align: idx >= 4 ? "right" : "left",
          });
          cx += cols[idx];
        });
        doc.y = hy + 20;
      };

      drawFoodHeader();

      foods.forEach((item, idx) => {
        const nameText = cleanText(item.name);
        const portionText = cleanText(item.portion || "Standard serving");
        doc.font("Helvetica").fontSize(8);
        const h1 = doc.heightOfString(nameText, { width: cols[2] - 10 });
        const h2 = doc.heightOfString(portionText, { width: cols[3] - 10 });
        const rowH = Math.max(18, Math.max(h1, h2) + 8);

        if (doc.y + rowH > doc.page.height - doc.page.margins.bottom) {
          doc.addPage();
          drawFoodHeader();
        }

        const ry = doc.y;
        doc.rect(left, ry, pageWidth, rowH).fill(idx % 2 === 0 ? "#FFFFFF" : pale);
        doc.rect(left, ry, pageWidth, rowH).strokeColor(line).lineWidth(0.35).stroke();

        const cells = [
          cleanText(item.day),
          cleanText(item.meal_type || "Snack"),
          nameText,
          portionText,
          `${Math.round(item.protein || 0)} g`,
          `${Math.round(item.kcal)} kcal`,
        ];
        let cx = left;
        doc.fillColor(body).font("Helvetica").fontSize(8);
        cells.forEach((val, cIdx) => {
          doc.text(val, cx + 5, ry + 5, {
            width: cols[cIdx] - 10,
            align: cIdx >= 4 ? "right" : "left",
          });
          cx += cols[cIdx];
        });
        doc.y = ry + rowH;
      });

      doc.moveDown(0.4);
      doc
        .fillColor(muted)
        .font("Helvetica")
        .fontSize(8)
        .text(
          "*Calories and macros are approximate reference estimates. Actual values vary by ingredient, brand, recipe, preparation and serving size.",
          left
        );
    } else {
      doc.fillColor(body).font("Helvetica").fontSize(9).text("No food entries have been recorded yet.", left);
    }

    doc.moveDown(0.9);
    ensureSpace(40);

    // Workout history section
    doc.fillColor(navy).font("Helvetica-Bold").fontSize(12).text("Workout history", left);
    doc.moveDown(0.35);

    if (workoutDays.length > 0) {
      const wCols = [130, 95, 95, pageWidth - 320];
      const drawWorkoutHeader = () => {
        const hy = doc.y;
        doc.rect(left, hy, pageWidth, 20).fill(navy);
        doc.fillColor("#FFFFFF").font("Helvetica-Bold").fontSize(8);
        doc.text("Date", left + 6, hy + 6, { width: wCols[0] - 12 });
        doc.text("Sessions", left + wCols[0] + 6, hy + 6, {
          width: wCols[1] - 12,
          align: "center",
        });
        doc.text("Total minutes", left + wCols[0] + wCols[1] + 6, hy + 6, {
          width: wCols[2] - 12,
          align: "center",
        });
        doc.text("Est. kcal burned", left + wCols[0] + wCols[1] + wCols[2] + 6, hy + 6, {
          width: wCols[3] - 12,
          align: "right",
        });
        doc.y = hy + 20;
      };

      drawWorkoutHeader();

      workoutDays.forEach((row, idx) => {
        if (doc.y + 18 > doc.page.height - doc.page.margins.bottom) {
          doc.addPage();
          drawWorkoutHeader();
        }
        const ry = doc.y;
        doc.rect(left, ry, pageWidth, 18).fill(idx % 2 === 0 ? "#FFFFFF" : pale);
        doc.rect(left, ry, pageWidth, 18).strokeColor(line).lineWidth(0.35).stroke();
        doc.fillColor(body).font("Helvetica").fontSize(8);
        doc.text(cleanText(row.day), left + 6, ry + 5, { width: wCols[0] - 12 });
        doc.text(String(row.sessions), left + wCols[0] + 6, ry + 5, {
          width: wCols[1] - 12,
          align: "center",
        });
        doc.text(`${Math.round(row.minutes || 0)} min`, left + wCols[0] + wCols[1] + 6, ry + 5, {
          width: wCols[2] - 12,
          align: "center",
        });
        doc.text(`${Math.round(row.caloriesBurned || 0)} kcal`, left + wCols[0] + wCols[1] + wCols[2] + 6, ry + 5, {
          width: wCols[3] - 12,
          align: "right",
        });
        doc.y = ry + 18;
      });
    } else {
      doc
        .fillColor(body)
        .font("Helvetica")
        .fontSize(9)
        .text("No completed workouts have been recorded yet.", left);
    }

    doc.moveDown(0.9);
    ensureSpace(32);
    doc
      .fillColor(muted)
      .font("Helvetica")
      .fontSize(8.5)
      .text(
        "FitAI provides general wellness information, not medical advice. This report does not set calorie targets or recommend restrictive eating. Keep the report private when it contains personal information.",
        left
      );

    // Add page footers
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const bottomY = doc.page.height - 34;
      doc.strokeColor(line).lineWidth(0.5).moveTo(left, bottomY).lineTo(left + pageWidth, bottomY).stroke();
      doc
        .fillColor("#68788B")
        .font("Helvetica")
        .fontSize(7.5)
        .text("FitAI - Personal data export", left, bottomY + 6, { lineBreak: false });
      doc.text(`Page ${i + 1}`, left, bottomY + 6, {
        width: pageWidth,
        align: "right",
        lineBreak: false,
      });
    }

    doc.end();
  });
}
