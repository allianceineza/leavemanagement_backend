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

const round2 = (n: number) => Math.round(n * 100) / 100;
const num = (v: unknown) => Number(v ?? 0);

function yearOf(req: AuthedRequest): number {
  const y = parseInt(asText(req.query.year), 10);
  return y >= 2000 && y <= 2100 ? y : new Date().getFullYear();
}

// Fills the months that have no data with 0, so a chart always has 12 bars
function twelve(rows: RowDataPacket[], key: string, valueKey: string): { month: number; value: number }[] {
  return Array.from({ length: 12 }, (_, i) => {
    const found = rows.find((r) => Number(r[key]) === i + 1);
    return { month: i + 1, value: found ? num(found[valueKey]) : 0 };
  });
}

/* ---------- one function per section, shared by the screen, the CSV and the PDF ---------- */

async function employeesSection() {
  const [byDept] = await pool.query<RowDataPacket[]>(
    `SELECT d.department_name AS label, COUNT(e.employee_id) AS value
     FROM departments d LEFT JOIN employees e ON e.department_id = d.department_id AND e.status = 'Active'
     GROUP BY d.department_id, d.department_name ORDER BY value DESC, d.department_name`
  );
  const [byStatus] = await pool.query<RowDataPacket[]>(
    "SELECT status AS label, COUNT(*) AS value FROM employees GROUP BY status ORDER BY value DESC"
  );
  const [byRole] = await pool.query<RowDataPacket[]>(
    `SELECT u.role AS label, COUNT(*) AS value
     FROM users u JOIN employees e ON e.employee_id = u.employee_id AND e.status = 'Active'
     GROUP BY u.role ORDER BY value DESC`
  );
  const [hires] = await pool.query<RowDataPacket[]>(
    `SELECT YEAR(hire_date) AS label, COUNT(*) AS value FROM employees
     WHERE hire_date >= DATE_SUB(CURDATE(), INTERVAL 5 YEAR)
     GROUP BY YEAR(hire_date) ORDER BY label`
  );
  const [totals] = await pool.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS total, SUM(status = 'Active') AS active,
            SUM(status = 'Active' AND hire_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)) AS joined_30
     FROM employees`
  );
  return {
    totals: { total: num(totals[0].total), active: num(totals[0].active), joined_last_30_days: num(totals[0].joined_30) },
    by_department: byDept.map((r) => ({ label: r.label, value: num(r.value) })),
    by_status: byStatus.map((r) => ({ label: r.label, value: num(r.value) })),
    by_role: byRole.map((r) => ({ label: r.label, value: num(r.value) })),
    hires_by_year: hires.map((r) => ({ label: String(r.label), value: num(r.value) })),
  };
}

async function leaveSection(year: number) {
  const [byType] = await pool.query<RowDataPacket[]>(
    `SELECT t.type_name AS label, COALESCE(SUM(r.number_of_days), 0) AS value
     FROM leave_types t LEFT JOIN leave_requests r ON r.leave_type_id = t.leave_type_id
       AND r.status = 'Approved' AND YEAR(r.start_date) = ?
     GROUP BY t.leave_type_id, t.type_name ORDER BY t.leave_type_id`,
    [year]
  );
  const [byMonth] = await pool.query<RowDataPacket[]>(
    `SELECT MONTH(start_date) AS month, SUM(number_of_days) AS days
     FROM leave_requests WHERE status = 'Approved' AND YEAR(start_date) = ? GROUP BY MONTH(start_date)`,
    [year]
  );
  const [byStatus] = await pool.query<RowDataPacket[]>(
    "SELECT status AS label, COUNT(*) AS value FROM leave_requests WHERE YEAR(start_date) = ? GROUP BY status",
    [year]
  );
  const [byDept] = await pool.query<RowDataPacket[]>(
    `SELECT d.department_name AS label, COALESCE(SUM(r.number_of_days), 0) AS value
     FROM departments d LEFT JOIN employees e ON e.department_id = d.department_id
     LEFT JOIN leave_requests r ON r.employee_id = e.employee_id AND r.status = 'Approved' AND YEAR(r.start_date) = ?
     GROUP BY d.department_id, d.department_name ORDER BY value DESC`,
    [year]
  );
  return {
    by_type: byType.map((r) => ({ label: r.label, value: num(r.value) })),
    by_month: twelve(byMonth, "month", "days").map((m) => ({ label: MONTH_NAMES[m.month - 1].slice(0, 3), value: m.value })),
    by_status: byStatus.map((r) => ({ label: r.label, value: num(r.value) })),
    by_department: byDept.map((r) => ({ label: r.label, value: num(r.value) })),
  };
}

async function recruitmentSection() {
  const [vac] = await pool.query<RowDataPacket[]>(
    "SELECT status AS label, COUNT(*) AS value FROM vacancies GROUP BY status"
  );
  const [stages] = await pool.query<RowDataPacket[]>(
    `SELECT status AS label, COUNT(*) AS value FROM applications
     GROUP BY status ORDER BY FIELD(status,'Applied','Shortlisted','Interview','Selected','Hired','Rejected','Withdrawn')`
  );
  const [perVacancy] = await pool.query<RowDataPacket[]>(
    `SELECT v.title AS label, COUNT(a.application_id) AS value
     FROM vacancies v LEFT JOIN applications a ON a.vacancy_id = v.vacancy_id
     GROUP BY v.vacancy_id, v.title ORDER BY value DESC LIMIT 10`
  );
  const [hire] = await pool.query<RowDataPacket[]>(
    `SELECT AVG(DATEDIFF(h.changed_at, a.applied_date)) AS days
     FROM applications a
     JOIN application_history h ON h.application_id = a.application_id AND h.to_status = 'Hired'`
  );
  return {
    vacancies_by_status: vac.map((r) => ({ label: r.label, value: num(r.value) })),
    applications_by_stage: stages.map((r) => ({ label: r.label, value: num(r.value) })),
    applications_per_vacancy: perVacancy.map((r) => ({ label: r.label, value: num(r.value) })),
    average_days_to_hire: hire[0].days === null ? null : round2(num(hire[0].days)),
  };
}

async function payrollSection(year: number) {
  const [byMonth] = await pool.query<RowDataPacket[]>(
    `SELECT period_month AS month, SUM(total_net) AS net, SUM(total_gross) AS gross, SUM(employee_count) AS people
     FROM payroll_runs WHERE period_year = ? AND status = 'Approved' GROUP BY period_month`,
    [year]
  );
  const [byDept] = await pool.query<RowDataPacket[]>(
    `SELECT p.department_name AS label, SUM(p.net_pay) AS value
     FROM payslips p JOIN payroll_runs r ON r.run_id = p.run_id
     WHERE r.period_year = ? AND r.status = 'Approved'
     GROUP BY p.department_name ORDER BY value DESC`,
    [year]
  );
  const [paid] = await pool.query<RowDataPacket[]>(
    `SELECT SUM(paid_at IS NOT NULL) AS paid, SUM(paid_at IS NULL) AS pending
     FROM payroll_runs WHERE period_year = ? AND status = 'Approved'`,
    [year]
  );
  const net = twelve(byMonth, "month", "net");
  return {
    net_by_month: net.map((m) => ({ label: MONTH_NAMES[m.month - 1].slice(0, 3), value: round2(m.value) })),
    net_by_department: byDept.map((r) => ({ label: r.label ?? "No department", value: round2(num(r.value)) })),
    total_net: round2(net.reduce((s, m) => s + m.value, 0)),
    runs_paid: num(paid[0].paid),
    runs_pending_payment: num(paid[0].pending),
  };
}

async function awardsSection(year: number) {
  const [byType] = await pool.query<RowDataPacket[]>(
    `SELECT t.name AS label, COUNT(a.award_id) AS value
     FROM award_types t LEFT JOIN employee_awards a ON a.award_type_id = t.award_type_id
       AND a.status = 'Awarded' AND YEAR(a.award_date) = ?
     GROUP BY t.award_type_id, t.name ORDER BY value DESC`,
    [year]
  );
  const [byMonth] = await pool.query<RowDataPacket[]>(
    `SELECT MONTH(award_date) AS month, COUNT(*) AS n FROM employee_awards
     WHERE status = 'Awarded' AND YEAR(award_date) = ? GROUP BY MONTH(award_date)`,
    [year]
  );
  const [byDept] = await pool.query<RowDataPacket[]>(
    `SELECT d.department_name AS label, COUNT(a.award_id) AS value
     FROM departments d LEFT JOIN employees e ON e.department_id = d.department_id
     LEFT JOIN employee_awards a ON a.employee_id = e.employee_id AND a.status = 'Awarded' AND YEAR(a.award_date) = ?
     GROUP BY d.department_id, d.department_name ORDER BY value DESC`,
    [year]
  );
  return {
    by_type: byType.map((r) => ({ label: r.label, value: num(r.value) })),
    by_month: twelve(byMonth, "month", "n").map((m) => ({ label: MONTH_NAMES[m.month - 1].slice(0, 3), value: m.value })),
    by_department: byDept.map((r) => ({ label: r.label, value: num(r.value) })),
  };
}

async function activitiesSection(year: number) {
  const [byCat] = await pool.query<RowDataPacket[]>(
    "SELECT category AS label, COUNT(*) AS value FROM activities WHERE YEAR(starts_at) = ? GROUP BY category",
    [year]
  );
  const [byStatus] = await pool.query<RowDataPacket[]>(
    "SELECT status AS label, COUNT(*) AS value FROM activities WHERE YEAR(starts_at) = ? GROUP BY status",
    [year]
  );
  const [top] = await pool.query<RowDataPacket[]>(
    `SELECT a.title AS label, COUNT(r.registration_id) AS value
     FROM activities a LEFT JOIN activity_registrations r ON r.activity_id = a.activity_id AND r.status = 'Registered'
     WHERE YEAR(a.starts_at) = ? GROUP BY a.activity_id, a.title ORDER BY value DESC LIMIT 10`,
    [year]
  );
  const [byDept] = await pool.query<RowDataPacket[]>(
    `SELECT d.department_name AS label, COUNT(r.registration_id) AS value
     FROM departments d LEFT JOIN employees e ON e.department_id = d.department_id
     LEFT JOIN activity_registrations r ON r.employee_id = e.employee_id AND r.status = 'Registered'
       AND r.activity_id IN (SELECT activity_id FROM activities WHERE YEAR(starts_at) = ?)
     GROUP BY d.department_id, d.department_name ORDER BY value DESC`,
    [year]
  );
  return {
    by_category: byCat.map((r) => ({ label: r.label, value: num(r.value) })),
    by_status: byStatus.map((r) => ({ label: r.label, value: num(r.value) })),
    participation_by_activity: top.map((r) => ({ label: r.label, value: num(r.value) })),
    participation_by_department: byDept.map((r) => ({ label: r.label, value: num(r.value) })),
  };
}

async function wellnessSection(year: number) {
  const [visitsMonth] = await pool.query<RowDataPacket[]>(
    `SELECT MONTH(visit_date) AS month, COUNT(*) AS n FROM facility_visits
     WHERE status = 'Confirmed' AND YEAR(visit_date) = ? GROUP BY MONTH(visit_date)`,
    [year]
  );
  const [costMonth] = await pool.query<RowDataPacket[]>(
    `SELECT period_month AS month, SUM(amount) AS cost FROM facility_statements
     WHERE period_year = ? AND status IN ('Approved','Paid') GROUP BY period_month`,
    [year]
  );
  const [byFacility] = await pool.query<RowDataPacket[]>(
    `SELECT f.name AS label, COUNT(v.visit_id) AS value
     FROM facilities f LEFT JOIN facility_visits v ON v.facility_id = f.facility_id
       AND v.status = 'Confirmed' AND YEAR(v.visit_date) = ?
     GROUP BY f.facility_id, f.name ORDER BY value DESC`,
    [year]
  );
  const [members] = await pool.query<RowDataPacket[]>(
    `SELECT f.name AS label, COUNT(en.enrollment_id) AS value
     FROM facilities f LEFT JOIN facility_enrollments en ON en.facility_id = f.facility_id AND en.status = 'Active'
     GROUP BY f.facility_id, f.name ORDER BY value DESC`
  );
  const [pending] = await pool.query<RowDataPacket[]>(
    `SELECT (SELECT COUNT(*) FROM facility_enrollments WHERE status = 'Pending') AS requests,
            (SELECT COUNT(*) FROM facility_visits WHERE status = 'Pending') AS visits`
  );
  return {
    visits_by_month: twelve(visitsMonth, "month", "n").map((m) => ({ label: MONTH_NAMES[m.month - 1].slice(0, 3), value: m.value })),
    cost_by_month: twelve(costMonth, "month", "cost").map((m) => ({ label: MONTH_NAMES[m.month - 1].slice(0, 3), value: round2(m.value) })),
    visits_by_facility: byFacility.map((r) => ({ label: r.label, value: num(r.value) })),
    members_by_facility: members.map((r) => ({ label: r.label, value: num(r.value) })),
    pending_enrollment_requests: num(pending[0].requests),
    pending_visits: num(pending[0].visits),
  };
}

/* ---------- the report endpoint ---------- */

const SECTIONS = ["employees", "leave", "recruitment", "payroll", "awards", "activities", "wellness"] as const;
type SectionName = (typeof SECTIONS)[number];

async function build(name: SectionName, year: number) {
  switch (name) {
    case "employees":
      return employeesSection();
    case "leave":
      return leaveSection(year);
    case "recruitment":
      return recruitmentSection();
    case "payroll":
      return payrollSection(year);
    case "awards":
      return awardsSection(year);
    case "activities":
      return activitiesSection(year);
    case "wellness":
      return wellnessSection(year);
  }
}

// Payroll figures are salary data: HR only
function allowed(req: AuthedRequest, name: SectionName): boolean {
  return name !== "payroll" || req.user!.role === "HR";
}

export async function getReport(req: AuthedRequest, res: Response): Promise<void> {
  const year = yearOf(req);
  try {
    const result: Record<string, unknown> = { year };
    for (const name of SECTIONS) {
      if (allowed(req, name)) result[name] = await build(name, year);
    }
    res.json({ data: result });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
  }
}

export async function getReportSection(req: AuthedRequest, res: Response): Promise<void> {
  const name = asText(req.params.section) as SectionName;
  if (!SECTIONS.includes(name)) {
    res.status(404).json({ message: "Unknown report section." });
    return;
  }
  if (!allowed(req, name)) {
    res.status(403).json({ message: "You do not have permission to see this report." });
    return;
  }
  try {
    res.json({ data: await build(name, yearOf(req)), year: yearOf(req) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
  }
}

/* ---------- downloads ---------- */

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
}

interface Point {
  label: string;
  value: number;
}

// Turns a section into a flat list: group name, label, value
function flatten(data: Record<string, unknown>): string[][] {
  const rows: string[][] = [];
  for (const [group, content] of Object.entries(data)) {
    const title = group.replace(/_/g, " ");
    if (Array.isArray(content)) {
      for (const p of content as Point[]) rows.push([title, String(p.label), String(p.value)]);
    } else if (content && typeof content === "object") {
      for (const [k, v] of Object.entries(content as Record<string, unknown>)) {
        rows.push([title, k.replace(/_/g, " "), String(v)]);
      }
    } else {
      rows.push(["summary", title, content === null ? "" : String(content)]);
    }
  }
  return rows;
}

export async function downloadSectionCsv(req: AuthedRequest, res: Response): Promise<void> {
  const name = asText(req.params.section) as SectionName;
  if (!SECTIONS.includes(name)) {
    res.status(404).json({ message: "Unknown report section." });
    return;
  }
  if (!allowed(req, name)) {
    res.status(403).json({ message: "You do not have permission to see this report." });
    return;
  }
  try {
    const year = yearOf(req);
    const data = (await build(name, year)) as Record<string, unknown>;
    const lines = [["Report", name, "Year", year, "Generated", todayString()].map(csvCell).join(",")];
    lines.push(["Group", "Item", "Value"].map(csvCell).join(","));
    for (const r of flatten(data)) lines.push(r.map(csvCell).join(","));
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="report-${name}-${year}.csv"`);
    res.send("\uFEFF" + lines.join("\r\n"));
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
  }
}

export async function downloadFullPdf(req: AuthedRequest, res: Response): Promise<void> {
  const year = yearOf(req);
  let sections: { name: SectionName; data: Record<string, unknown> }[] = [];
  let by = "";
  try {
    for (const name of SECTIONS) {
      if (allowed(req, name)) sections.push({ name, data: (await build(name, year)) as Record<string, unknown> });
    }
    const [u] = await pool.query<RowDataPacket[]>("SELECT full_name FROM users WHERE user_id = ?", [req.user!.userId]);
    by = u[0]?.full_name ?? "";
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
    return;
  }

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="system-report-${year}.pdf"`);

  const doc = new PDFDocument({ size: "A4", margin: 40 });
  doc.pipe(res);
  doc.font("Helvetica-Bold").fontSize(20).text("System report");
  doc.font("Helvetica").fontSize(11).text(`Year ${year}. Generated on ${todayString()}${by ? " by " + by : ""}.`);
  if (req.user!.role !== "HR") doc.text("Payroll figures are not included in this copy.");

  for (const s of sections) {
    doc.addPage();
    doc.font("Helvetica-Bold").fontSize(16).text(s.name.charAt(0).toUpperCase() + s.name.slice(1));
    doc.moveDown(0.5);
    for (const [group, content] of Object.entries(s.data)) {
      if (doc.y > doc.page.height - 120) doc.addPage();
      doc.font("Helvetica-Bold").fontSize(11).text(group.replace(/_/g, " "));
      doc.font("Helvetica").fontSize(10);
      if (Array.isArray(content)) {
        const points = content as Point[];
        const max = Math.max(1, ...points.map((p) => p.value));
        if (!points.length) doc.text("No data.");
        for (const p of points) {
          if (doc.y > doc.page.height - 60) doc.addPage();
          const y = doc.y;
          doc.text(String(p.label).slice(0, 34), 40, y, { width: 190, lineBreak: false });
          doc.rect(235, y + 1, Math.max(1, (p.value / max) * 200), 8).fill("#2563eb");
          doc.fillColor("black").text(String(p.value), 445, y, { width: 100, lineBreak: false });
          doc.y = y + 15;
        }
      } else if (content && typeof content === "object") {
        for (const [k, v] of Object.entries(content as Record<string, unknown>)) {
          doc.text(`${k.replace(/_/g, " ")}: ${v}`);
        }
      } else {
        doc.text(content === null ? "Not enough data yet." : String(content));
      }
      doc.moveDown(0.7);
    }
  }
  doc.end();
}