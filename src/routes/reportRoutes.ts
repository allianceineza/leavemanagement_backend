import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth";
import {
  getReport,
  getReportSection,
  downloadSectionCsv,
  downloadFullPdf,
} from "../controllers/reportControlller";
import {
  getDetail,
  downloadDetailCsv,
  downloadDetailPdf,
} from "../controllers/reportDetailController";

const router = Router();

// HR and the Chief see reports. Payroll is filtered to HR inside the controller.
router.use(requireAuth, requireRole("HR", "Chief"));

router.get("/", getReport);
router.get("/pdf", downloadFullPdf);
router.get("/:section", getReportSection);
router.get("/:section/csv", downloadSectionCsv);
router.get("/detail/:section", getDetail);
router.get("/detail/:section/csv", downloadDetailCsv);
router.get("/detail/:section/pdf", downloadDetailPdf);

export default router;