import type { Response } from "express";
import type { RowDataPacket } from "mysql2";
import PDFDocument from "pdfkit";
import { pool } from "../db";
import type { AuthedRequest } from "../middleware/auth";

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function todayString(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const day = (v: unknown) => String(v).slice(0, 10);
const money = (n: number) => Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

interface Column {
  label: string;
  w: number;
  right?: boolean;
}

// A simple table helper shared by every PDF here
function drawTable(doc: PDFKit.PDFDocument, columns: Column[], rows: string[][], startY: number): void {
  const left = 40;
  const totalWidth = columns.reduce((s, c) => s + c.w, 0);
  let y = startY;

  const row = (cells: string[], bold: boolean) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(9);
    let x = left;
    cells.forEach((text, i) => {
      doc.text(text, x, y, {
        width: columns[i].w - 6,
        align: columns[i].right ? "right" : "left",
        lineBreak: false,
        ellipsis: true,
      });
      x += columns[i].w;
    });
    y += 16;
  };

  const header = () => {
    row(columns.map((c) => c.label), true);
    doc.moveTo(left, y - 3).lineTo(left + totalWidth, y - 3).stroke();
    y += 2;
  };

  header();
  rows.forEach((r) => {
    if (y > doc.page.height - 60) {
      doc.addPage();
      y = 40;
      header();
    }
    row(r, false);
  });
}

async function generatedBy(userId: number): Promise<string> {
  const [u] = await pool.query<RowDataPacket[]>("SELECT full_name FROM users WHERE user_id = ?", [userId]);
  return u[0]?.full_name ?? "";
}

/* ---------- visits per employee per month (a grid, for the screen) ---------- */

export async function visitsByMonth(req: AuthedRequest, res: Response): Promise<void> {
  const year = parseInt(asText(req.query.year), 10) || new Date().getFullYear();
  const month = parseInt(asText(req.query.month), 10) || new Date().getMonth() + 1;
  const facilityId = parseInt(asText(req.query.facility_id), 10) || null;

  if (month < 1 || month > 12) {
    res.status(400).json({ message: "The month must be from 1 to 12." });
    return;
  }

  try {
    const params: (string | number)[] = [year, month];
    let facilityFilter = "";
    if (facilityId) {
      facilityFilter = "AND en.facility_id = ?";
      params.push(facilityId);
    }

    // Every active member, with their confirmed and pending visits that month
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT e.employee_id, e.full_name, e.employee_code, d.department_name,
              f.facility_id, f.name AS facility_name,
              (SELECT COUNT(*) FROM facility_visits v
                 WHERE v.facility_id = en.facility_id AND v.employee_id = en.employee_id
                   AND v.status = 'Confirmed' AND YEAR(v.visit_date) = ? AND MONTH(v.visit_date) = ?) AS confirmed,
              (SELECT COUNT(*) FROM facility_visits v
                 WHERE v.facility_id = en.facility_id AND v.employee_id = en.employee_id
                   AND v.status = 'Pending' AND YEAR(v.visit_date) = ? AND MONTH(v.visit_date) = ?) AS pending
       FROM facility_enrollments en
       JOIN employees e ON e.employee_id = en.employee_id
       JOIN departments d ON d.department_id = e.department_id
       JOIN facilities f ON f.facility_id = en.facility_id
       WHERE en.status = 'Active' ${facilityFilter}
       ORDER BY f.name, e.full_name`,
      [year, month, year, month, ...(facilityId ? [facilityId] : [])]
    );

    const data = rows.map((r) => ({ ...r, confirmed: Number(r.confirmed), pending: Number(r.pending) }));
    res.json({
      data,
      summary: {
        year,
        month,
        members: data.length,
        visited: data.filter((r) => r.confirmed + r.pending > 0).length,
        not_visited: data.filter((r) => r.confirmed + r.pending === 0).length,
        confirmed_visits: data.reduce((s, r) => s + r.confirmed, 0),
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
  }
}

/* ---------- PDF: one employee's visits ---------- */

export async function employeeVisitsPdf(req: AuthedRequest, res: Response): Promise<void> {
  const employeeId = parseInt(String(req.params.employeeId), 10);
  const from = asText(req.query.from);
  const to = asText(req.query.to);
  if (!employeeId) {
    res.status(400).json({ message: "Invalid employee id." });
    return;
  }
  const dateOk = (v: string) => !v || /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!dateOk(from) || !dateOk(to)) {
    res.status(400).json({ message: "Dates must be YYYY-MM-DD." });
    return;
  }
  if (from && to && to < from) {
    res.status(400).json({ message: "The end date cannot be before the start date." });
    return;
  }

  let emp: RowDataPacket;
  let rows: RowDataPacket[];
  let by = "";
  try {
    const [e] = await pool.query<RowDataPacket[]>(
      `SELECT e.full_name, e.employee_code, d.department_name
       FROM employees e JOIN departments d ON d.department_id = e.department_id
       WHERE e.employee_id = ?`,
      [employeeId]
    );
    if (!e[0]) {
      res.status(404).json({ message: "Employee not found." });
      return;
    }
    emp = e[0];

    const where = ["v.employee_id = ?"];
    const params: (string | number)[] = [employeeId];
    if (from) {
      where.push("v.visit_date >= ?");
      params.push(from);
    }
    if (to) {
      where.push("v.visit_date <= ?");
      params.push(to);
    }
    const [r] = await pool.query<RowDataPacket[]>(
      `SELECT v.visit_date, f.name AS facility_name, f.facility_type, v.source, v.status
       FROM facility_visits v JOIN facilities f ON f.facility_id = v.facility_id
       WHERE ${where.join(" AND ")} ORDER BY v.visit_date DESC`,
      params
    );
    rows = r;
    by = await generatedBy(req.user!.userId);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
    return;
  }

  const safe = String(emp.full_name).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "employee";
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="visits-${safe}-${todayString()}.pdf"`);

  const doc = new PDFDocument({ size: "A4", margin: 40 });
  doc.pipe(res);
  doc.font("Helvetica-Bold").fontSize(18).text("Wellness visit record");
  doc.moveDown(0.3);
  doc.font("Helvetica").fontSize(11);
  doc.text(`Employee: ${emp.full_name}${emp.employee_code ? ` (${emp.employee_code})` : ""}`);
  doc.text(`Department: ${emp.department_name}`);
  doc.text(`Period: ${from || "start"} to ${to || "today"}`);
  const confirmed = rows.filter((r) => r.status === "Confirmed").length;
  doc.text(`Visits: ${rows.length} recorded, ${confirmed} confirmed`);
  doc.text(`Generated on ${todayString()}${by ? " by " + by : ""}`);

  drawTable(
    doc,
    [
      { label: "Date", w: 80 },
      { label: "Facility", w: 180 },
      { label: "Type", w: 90 },
      { label: "Recorded as", w: 95 },
      { label: "Status", w: 70 },
    ],
    rows.map((r) => [day(r.visit_date), r.facility_name, r.facility_type, r.source, r.status]),
    doc.y + 14
  );
  if (!rows.length) doc.text("No visits in this period.", 40, doc.y + 20);
  doc.end();
}

/* ---------- PDF: the wellness report for a month ---------- */

export async function monthlyReportPdf(req: AuthedRequest, res: Response): Promise<void> {
  const year = parseInt(asText(req.query.year), 10) || new Date().getFullYear();
  const month = parseInt(asText(req.query.month), 10) || new Date().getMonth() + 1;
  if (month < 1 || month > 12) {
    res.status(400).json({ message: "The month must be from 1 to 12." });
    return;
  }

  let visits: RowDataPacket[];
  let facilities: RowDataPacket[];
  let by = "";
  try {
    const [v] = await pool.query<RowDataPacket[]>(
      `SELECT e.full_name, e.employee_code, d.department_name, f.name AS facility_name,
              SUM(v.status = 'Confirmed') AS confirmed, SUM(v.status = 'Pending') AS pending
       FROM facility_visits v
       JOIN employees e ON e.employee_id = v.employee_id
       JOIN departments d ON d.department_id = e.department_id
       JOIN facilities f ON f.facility_id = v.facility_id
       WHERE YEAR(v.visit_date) = ? AND MONTH(v.visit_date) = ? AND v.status <> 'Rejected'
       GROUP BY e.employee_id, f.facility_id, e.full_name, e.employee_code, d.department_name, f.name
       ORDER BY f.name, e.full_name`,
      [year, month]
    );
    visits = v;

    const [f] = await pool.query<RowDataPacket[]>(
      `SELECT f.name,
              (SELECT COUNT(*) FROM facility_enrollments en WHERE en.facility_id = f.facility_id AND en.status = 'Active') AS members,
              COALESCE((SELECT SUM(s.amount) FROM facility_statements s
                          JOIN facility_agreements a ON a.agreement_id = s.agreement_id
                          WHERE a.facility_id = f.facility_id AND s.period_year = ? AND s.period_month = ?
                            AND s.status IN ('Approved','Paid')), 0) AS cost
       FROM facilities f ORDER BY f.name`,
      [year, month]
    );
    facilities = f;
    by = await generatedBy(req.user!.userId);
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
    return;
  }

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="wellness-report-${year}-${String(month).padStart(2, "0")}.pdf"`);

  const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 40 });
  doc.pipe(res);
  doc.font("Helvetica-Bold").fontSize(18).text(`Wellness report: ${MONTH_NAMES[month - 1]} ${year}`);
  doc.moveDown(0.3);
  doc.font("Helvetica").fontSize(10);
  doc.text(`Generated on ${todayString()}${by ? " by " + by : ""}. Only confirmed visits are billed.`);

  doc.moveDown(0.8);
  doc.font("Helvetica-Bold").fontSize(12).text("Facilities");
  drawTable(
    doc,
    [
      { label: "Facility", w: 260 },
      { label: "Active members", w: 120, right: true },
      { label: "Approved cost", w: 140, right: true },
    ],
    facilities.map((r) => [r.name, String(Number(r.members)), money(Number(r.cost))]),
    doc.y + 8
  );

  doc.addPage();
  doc.font("Helvetica-Bold").fontSize(12).text("Who visited");
  drawTable(
    doc,
    [
      { label: "Facility", w: 150 },
      { label: "Employee", w: 170 },
      { label: "Code", w: 70 },
      { label: "Department", w: 130 },
      { label: "Confirmed", w: 80, right: true },
      { label: "Pending", w: 80, right: true },
    ],
    visits.map((r) => [
      r.facility_name,
      r.full_name,
      r.employee_code ?? "",
      r.department_name,
      String(Number(r.confirmed)),
      String(Number(r.pending)),
    ]),
    doc.y + 8
  );
  if (!visits.length) doc.font("Helvetica").fontSize(10).text("No visits this month.", 40, doc.y + 20);
  doc.end();
}