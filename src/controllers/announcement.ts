import type { Response } from "express";
import type { RowDataPacket } from "mysql2";
import { pool } from "../db";
import type { AuthedRequest } from "../middleware/auth";

function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// POST /announcements  (HR only)
// Body: { audience: "all" | "department" | "employee", department_id, employee_id, title, message, link }
export async function sendAnnouncement(req: AuthedRequest, res: Response): Promise<void> {
  const audience = asText(req.body.audience);
  const title = asText(req.body.title);
  const message = asText(req.body.message);
  const link = asText(req.body.link) || null;
  const departmentId = parseInt(String(req.body.department_id ?? ""), 10) || 0;
  const employeeId = parseInt(String(req.body.employee_id ?? ""), 10) || 0;

  if (!["all", "department", "employee"].includes(audience)) {
    res.status(400).json({ message: "Choose who should receive the message." });
    return;
  }
  if (!title || !message) {
    res.status(400).json({ message: "A title and a message are required." });
    return;
  }
  if (title.length > 150 || message.length > 2000) {
    res.status(400).json({ message: "The title or message is too long." });
    return;
  }
  // Only links inside the system are allowed
  if (link && !link.startsWith("/")) {
    res.status(400).json({ message: "The link must start with / and point inside the system." });
    return;
  }
  if (audience === "department" && !departmentId) {
    res.status(400).json({ message: "Choose a department." });
    return;
  }
  if (audience === "employee" && !employeeId) {
    res.status(400).json({ message: "Choose an employee." });
    return;
  }

  try {
    let sql = "SELECT employee_id FROM employees WHERE status = 'Active'";
    const params: number[] = [];
    if (audience === "department") {
      sql += " AND department_id = ?";
      params.push(departmentId);
    } else if (audience === "employee") {
      sql += " AND employee_id = ?";
      params.push(employeeId);
    }

    const [people] = await pool.query<RowDataPacket[]>(sql, params);
    if (people.length === 0) {
      res.status(404).json({ message: "No active employees match this audience." });
      return;
    }

    // One row per person, so each employee can read and mark their own copy
    const values = people.map((p) => [p.employee_id, "Announcement", title, message, link]);
    await pool.query(
      "INSERT INTO notifications (employee_id, category, title, message, link) VALUES ?",
      [values]
    );

    res.json({ sent: values.length });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Database error" });
  }
}