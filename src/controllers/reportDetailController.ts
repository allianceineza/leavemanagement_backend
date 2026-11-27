import type { Response } from "express";
import type { RowDataPacket } from "mysql2";
import PDFDocument from "pdfkit";
import { pool } from "../db";
import type { AuthedRequest } from "../middleware/auth";

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function todayString(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const day = (v: unknown) => (v === null || v === undefined ? "" : String(v).slice(0, 10));
const money = (n: unknown) =>
  Number(n ?? 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

interface Column {
  key: string;
  label: string;
  width: number; // used by the PDF
}
interface Detail {
  title: string;
  columns: Column[];
  rows: Record<string, string | number | null>[];
}

const SECTIONS = ["employees", "leave", "recruitment", "payroll", "awards", "activities", "wellness"] as const;
type Section = (typeof SECTIONS)[number];

function intOrNull(v: unknown): number | null {
  const n = parseInt(asText(v), 10);
  return n > 0 ? n : null;
}

interface Filters {
  year: number;
  month: number | null;
  departmentId: number | null;
  typeId: number | null; // leave type, award type, activity, facility or vacancy, depending on the section
  status: string;
  category: string;
  search: string;
}

function readFilters(req: AuthedRequest): Filters {
  const y = parseInt(asText(req.query.year), 10);
  const m = parseInt(asText(req.query.month), 10);
  return {
    year: y >= 2000 && y <= 2100 ? y : new Date().getFullYear(),
    month: m >= 1 && m <= 12 ? m : null,
    departmentId: intOrNull(req.query.department_id),
    typeId: intOrNull(req.query.type_id),
    status: asText(req.query.status),
    category: asText(req.query.category),
    search: asText(req.query.search),
  };
}

// Adds a name search and a department filter the same way for every section
function personFilters(f: Filters, where: string[], params: (string | number)[], alias = "e"): void {
  if (f.departmentId) {
    where.push(`${alias}.department_id = ?`);
    params.push(f.departmentId);
  }
  if (f.search) {
    where.push(`(${alias}.full_name LIKE ? OR ${alias}.employee_code LIKE ?)`);
    params.push(`%${f.search}%`, `%${f.search}%`);
  }
}

const LIMIT = 5000;

async function employeesDetail(f: Filters): Promise<Detail> {
  const where: string[] = [];
  const params: (string | number)[] = [];
  personFilters(f, where, params);
  if (f.status) {
    where.push("e.status = ?");
    params.push(f.status);
  }
  if (f.category) {
    where.push("u.role = ?");
    params.push(f.category);
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT e.employee_code, e.full_name, d.department_name, e.job_title, e.status, u.role,
            e.hire_date, m.full_name AS manager
     FROM employees e
     JOIN departments d ON d.department_id = e.department_id
     LEFT JOIN users u ON u.employee_id = e.employee_id
     LEFT JOIN employees m ON m.employee_id = e.manager_id
     ${where.length ? "WHERE " + where.join(" AND ") : ""}
     ORDER BY e.full_name LIMIT ${LIMIT}`,
    params
  );
  return {
    title: "Employees",
    columns: [
      { key: "code", label: "Code", width: 60 },
      { key: "name", label: "Name", width: 130 },
      { key: "department", label: "Department", width: 95 },
      { key: "title", label: "Job title", width: 95 },
      { key: "status", label: "Status", width: 55 },
      { key: "role", label: "Role", width: 55 },
      { key: "hired", label: "Hired", width: 65 },
    ],
    rows: rows.map((r) => ({
      code: r.employee_code, name: r.full_name, department: r.department_name, title: r.job_title,
      status: r.status, role: r.role, hired: day(r.hire_date),
    })),
  };
}

async function leaveDetail(f: Filters): Promise<Detail> {
  const where = ["YEAR(r.start_date) = ?"];
  const params: (string | number)[] = [f.year];
  personFilters(f, where, params);
  if (f.month) {
    where.push("MONTH(r.start_date) = ?");
    params.push(f.month);
  }
  if (f.typeId) {
    where.push("r.leave_type_id = ?");
    params.push(f.typeId);
  }
  if (f.status) {
    where.push("r.status = ?");
    params.push(f.status);
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT e.employee_code, e.full_name, d.department_name, t.type_name, r.start_date, r.end_date,
            r.number_of_days, r.status, r.reason, a.full_name AS decided_by
     FROM leave_requests r
     JOIN employees e ON e.employee_id = r.employee_id
     JOIN departments d ON d.department_id = e.department_id
     JOIN leave_types t ON t.leave_type_id = r.leave_type_id
     LEFT JOIN employees a ON a.employee_id = r.approved_by
     WHERE ${where.join(" AND ")}
     ORDER BY r.start_date DESC, e.full_name LIMIT ${LIMIT}`,
    params
  );
  return {
    title: "Leave",
    columns: [
      { key: "name", label: "Name", width: 105 },
      { key: "department", label: "Department", width: 80 },
      { key: "type", label: "Leave type", width: 60 },
      { key: "from", label: "From", width: 62 },
      { key: "to", label: "To", width: 62 },
      { key: "days", label: "Days", width: 32 },
      { key: "status", label: "Status", width: 55 },
      { key: "decidedBy", label: "Decided by", width: 85 },
    ],
    rows: rows.map((r) => ({
      name: r.full_name, department: r.department_name, type: r.type_name,
      from: day(r.start_date), to: day(r.end_date), days: Number(r.number_of_days),
      status: r.status, decidedBy: r.decided_by, reason: r.reason, code: r.employee_code,
    })),
  };
}

async function recruitmentDetail(f: Filters): Promise<Detail> {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (f.typeId) {
    where.push("a.vacancy_id = ?");
    params.push(f.typeId);
  }
  if (f.status) {
    where.push("a.status = ?");
    params.push(f.status);
  }
  if (f.departmentId) {
    where.push("v.department_id = ?");
    params.push(f.departmentId);
  }
  if (f.search) {
    where.push("(p.full_name LIKE ? OR p.email LIKE ?)");
    params.push(`%${f.search}%`, `%${f.search}%`);
  }
  where.push("YEAR(a.applied_date) = ?");
  params.push(f.year);
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT p.full_name, p.email, p.phone, v.title AS vacancy, d.department_name, a.status, a.applied_date,
            (SELECT COUNT(*) FROM interviews i WHERE i.application_id = a.application_id) AS interviews,
            (SELECT MAX(i.score) FROM interviews i WHERE i.application_id = a.application_id) AS best_score
     FROM applications a
     JOIN applicants p ON p.applicant_id = a.applicant_id
     JOIN vacancies v ON v.vacancy_id = a.vacancy_id
     JOIN departments d ON d.department_id = v.department_id
     WHERE ${where.join(" AND ")}
     ORDER BY a.applied_date DESC, p.full_name LIMIT ${LIMIT}`,
    params
  );
  return {
    title: "Recruitment",
    columns: [
      { key: "name", label: "Applicant", width: 105 },
      { key: "vacancy", label: "Vacancy", width: 100 },
      { key: "department", label: "Department", width: 75 },
      { key: "stage", label: "Stage", width: 65 },
      { key: "applied", label: "Applied", width: 62 },
      { key: "interviews", label: "Interviews", width: 40 },
      { key: "score", label: "Best score", width: 40 },
    ],
    rows: rows.map((r) => ({
      name: r.full_name, vacancy: r.vacancy, department: r.department_name, stage: r.status,
      applied: day(r.applied_date), interviews: Number(r.interviews),
      score: r.best_score === null ? null : Number(r.best_score), email: r.email, phone: r.phone,
    })),
  };
}

async function payrollDetail(f: Filters): Promise<Detail> {
  const where = ["r.period_year = ?", "r.status = 'Approved'"];
  const params: (string | number)[] = [f.year];
  if (f.month) {
    where.push("r.period_month = ?");
    params.push(f.month);
  }
  if (f.departmentId) {
    where.push("e.department_id = ?");
    params.push(f.departmentId);
  }
  if (f.search) {
    where.push("(p.employee_name LIKE ? OR p.employee_code LIKE ?)");
    params.push(`%${f.search}%`, `%${f.search}%`);
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT p.employee_code, p.employee_name, p.department_name, r.period_year, r.period_month,
            p.basic_salary, p.total_allowances, p.gross_pay, p.total_deductions, p.net_pay, r.paid_at
     FROM payslips p
     JOIN payroll_runs r ON r.run_id = p.run_id
     JOIN employees e ON e.employee_id = p.employee_id
     WHERE ${where.join(" AND ")}
     ORDER BY r.period_year DESC, r.period_month DESC, p.employee_name LIMIT ${LIMIT}`,
    params
  );
  return {
    title: "Payroll",
    columns: [
      { key: "name", label: "Name", width: 105 },
      { key: "department", label: "Department", width: 75 },
      { key: "month", label: "Month", width: 45 },
      { key: "basic", label: "Basic", width: 60 },
      { key: "allowances", label: "Allowances", width: 58 },
      { key: "gross", label: "Gross", width: 60 },
      { key: "deductions", label: "Deductions", width: 58 },
      { key: "net", label: "Net pay", width: 62 },
    ],
    rows: rows.map((r) => ({
      name: r.employee_name, department: r.department_name,
      month: `${r.period_year}-${String(r.period_month).padStart(2, "0")}`,
      basic: Number(r.basic_salary), allowances: Number(r.total_allowances), gross: Number(r.gross_pay),
      deductions: Number(r.total_deductions), net: Number(r.net_pay),
      paid: r.paid_at ? "Paid" : "Not yet", code: r.employee_code,
    })),
  };
}

async function awardsDetail(f: Filters): Promise<Detail> {
  const where = ["a.status = 'Awarded'", "YEAR(a.award_date) = ?"];
  const params: (string | number)[] = [f.year];
  personFilters(f, where, params);
  if (f.month) {
    where.push("MONTH(a.award_date) = ?");
    params.push(f.month);
  }
  if (f.typeId) {
    where.push("a.award_type_id = ?");
    params.push(f.typeId);
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT e.employee_code, e.full_name, d.department_name, t.name AS award, a.award_date, a.reason,
            g.full_name AS given_by
     FROM employee_awards a
     JOIN employees e ON e.employee_id = a.employee_id
     JOIN departments d ON d.department_id = e.department_id
     JOIN award_types t ON t.award_type_id = a.award_type_id
     LEFT JOIN users g ON g.user_id = a.awarded_by
     WHERE ${where.join(" AND ")}
     ORDER BY a.award_date DESC, e.full_name LIMIT ${LIMIT}`,
    params
  );
  return {
    title: "Awards",
    columns: [
      { key: "name", label: "Name", width: 105 },
      { key: "department", label: "Department", width: 80 },
      { key: "award", label: "Award", width: 90 },
      { key: "date", label: "Date", width: 62 },
      { key: "reason", label: "Reason", width: 130 },
      { key: "givenBy", label: "Given by", width: 70 },
    ],
    rows: rows.map((r) => ({
      name: r.full_name, department: r.department_name, award: r.award, date: day(r.award_date),
      reason: r.reason, givenBy: r.given_by, code: r.employee_code,
    })),
  };
}

async function activitiesDetail(f: Filters): Promise<Detail> {
  const where = ["r.status = 'Registered'", "YEAR(a.starts_at) = ?"];
  const params: (string | number)[] = [f.year];
  personFilters(f, where, params);
  if (f.month) {
    where.push("MONTH(a.starts_at) = ?");
    params.push(f.month);
  }
  if (f.typeId) {
    where.push("r.activity_id = ?");
    params.push(f.typeId);
  }
  if (f.category) {
    where.push("a.category = ?");
    params.push(f.category);
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT e.employee_code, e.full_name, d.department_name, a.title, a.category, a.starts_at,
            a.status AS activity_status, t.name AS team
     FROM activity_registrations r
     JOIN activities a ON a.activity_id = r.activity_id
     JOIN employees e ON e.employee_id = r.employee_id
     JOIN departments d ON d.department_id = e.department_id
     LEFT JOIN activity_teams t ON t.team_id = r.team_id
     WHERE ${where.join(" AND ")}
     ORDER BY a.starts_at DESC, e.full_name LIMIT ${LIMIT}`,
    params
  );
  return {
    title: "Activities",
    columns: [
      { key: "name", label: "Name", width: 105 },
      { key: "department", label: "Department", width: 80 },
      { key: "activity", label: "Activity", width: 110 },
      { key: "category", label: "Category", width: 65 },
      { key: "date", label: "Date", width: 62 },
      { key: "team", label: "Team", width: 70 },
    ],
    rows: rows.map((r) => ({
      name: r.full_name, department: r.department_name, activity: r.title, category: r.category,
      date: day(r.starts_at), team: r.team, code: r.employee_code, status: r.activity_status,
    })),
  };
}

async function wellnessDetail(f: Filters): Promise<Detail> {
  const where = ["YEAR(v.visit_date) = ?"];
  const params: (string | number)[] = [f.year];
  personFilters(f, where, params);
  if (f.month) {
    where.push("MONTH(v.visit_date) = ?");
    params.push(f.month);
  }
  if (f.typeId) {
    where.push("v.facility_id = ?");
    params.push(f.typeId);
  }
  if (f.status) {
    where.push("v.status = ?");
    params.push(f.status);
  }
  const [rows] = await pool.query<RowDataPacket[]>(
    `SELECT e.employee_code, e.full_name, d.department_name, fa.name AS facility, v.visit_date, v.status, v.source
     FROM facility_visits v
     JOIN employees e ON e.employee_id = v.employee_id
     JOIN departments d ON d.department_id = e.department_id
     JOIN facilities fa ON fa.facility_id = v.facility_id
     WHERE ${where.join(" AND ")}
     ORDER BY v.visit_date DESC, e.full_name LIMIT ${LIMIT}`,
    params
  );
  return {
    title: "Wellness visits",
    columns: [
      { key: "name", label: "Name", width: 110 },
      { key: "department", label: "Department", width: 85 },
      { key: "facility", label: "Facility", width: 110 },
      { key: "date", label: "Date", width: 65 },
      { key: "status", label: "Status", width: 60 },
      { key: "source", label: "Recorded as", width: 75 },
    ],
    rows: rows.map((r) => ({
      name: r.full_name, department: r.department_name, facility: r.facility, date: day(r.visit_date),
      status: r.status, source: r.source, code: r.employee_code,
    })),
  };
}

async function build(section: Section, f: Filters): Promise<Detail> {
  switch (section) {
    case "employees":
      return employeesDetail(f);
    case "leave":
      return leaveDetail(f);
    case "recruitment":
      return recruitmentDetail(f);
    case "payroll":
      return payrollDetail(f);
    case "awards":
      return awardsDetail(f);
    case "activities":
      return activitiesDetail(f);
    case "wellness":
      return wellnessDetail(f);
  }
}

// Payroll lists show salaries by name: HR only
function check(req: AuthedRequest, res: Response): Section | null {
  const section = asText(req.params.section) as Section;
  if (!SECTIONS.includes(section)) {
    res.status(404).json({ message: "Unknown report section." });
    return null;
  }
  if (section === "payroll" && req.user!.role !== "HR") {
    res.status(403).json({ message: "You do not have permission to see this report." });
    return null;
  }
  return section;
}

export async function getDetail(req: AuthedRequest, res: Response): Promise<void> {
  const section = check(req, res);
  if (!section) return;
  try {
    const detail = await build(section, readFilters(req));
    res.json({ data: detail, truncated: detail.rows.length >= LIMIT });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
  }
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
}

export async function downloadDetailCsv(req: AuthedRequest, res: Response): Promise<void> {
  const section = check(req, res);
  if (!section) return;
  try {
    const f = readFilters(req);
    const detail = await build(section, f);
    // The CSV carries every field we hold, not only the columns that fit the PDF page
    const keys = Array.from(new Set(detail.rows.flatMap((r) => Object.keys(r))));
    const lines = [
      ["Report", detail.title, "Year", f.year, "Generated", todayString(), "Rows", detail.rows.length].map(csvCell).join(","),
      keys.map(csvCell).join(","),
    ];
    for (const r of detail.rows) lines.push(keys.map((k) => csvCell(r[k])).join(","));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="detail-${section}-${f.year}.csv"`);
    res.send("\uFEFF" + lines.join("\r\n"));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
  }
}

export async function downloadDetailPdf(req: AuthedRequest, res: Response): Promise<void> {
  const section = check(req, res);
  if (!section) return;

  let detail: Detail;
  let by = "";
  const f = readFilters(req);
  try {
    detail = await build(section, f);
    const [u] = await pool.query<RowDataPacket[]>("SELECT full_name FROM users WHERE user_id = ?", [req.user!.userId]);
    by = u[0]?.full_name ?? "";
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
    return;
  }

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="detail-${section}-${f.year}.pdf"`);

  const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 36 });
  doc.pipe(res);
  doc.font("Helvetica-Bold").fontSize(16).text(`${detail.title}: detailed list`);
  doc.font("Helvetica").fontSize(9).text(
    `Year ${f.year}${f.month ? `, month ${f.month}` : ""}. ${detail.rows.length} row(s). Generated on ${todayString()}${by ? " by " + by : ""}.`
  );
  if (section === "payroll") doc.text("Confidential: contains salary information.");

  const left = 36;
  const totalWidth = detail.columns.reduce((s, c) => s + c.width, 0);
  const scale = Math.min(1.45, (doc.page.width - 72) / totalWidth);
  const cols = detail.columns.map((c) => ({ ...c, width: c.width * scale }));
  let y = doc.y + 10;

  const isMoney = (key: string) => ["basic", "allowances", "gross", "deductions", "net"].includes(key);
  const row = (cells: string[], bold: boolean) => {
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(8);
    let x = left;
    cells.forEach((text, i) => {
      doc.text(text, x, y, { width: cols[i].width - 4, lineBreak: false, ellipsis: true });
      x += cols[i].width;
    });
    y += 14;
  };
  const header = () => {
    row(cols.map((c) => c.label), true);
    doc.moveTo(left, y - 3).lineTo(left + cols.reduce((s, c) => s + c.width, 0), y - 3).stroke();
    y += 2;
  };

  header();
  for (const r of detail.rows) {
    if (y > doc.page.height - 50) {
      doc.addPage();
      y = 36;
      header();
    }
    row(
      cols.map((c) => {
        const v = r[c.key];
        if (v === null || v === undefined) return "";
        return isMoney(c.key) ? money(v) : String(v);
      }),
      false
    );
  }
  if (!detail.rows.length) doc.font("Helvetica").fontSize(10).text("No rows match these filters.", left, y + 6);
  doc.end();
}