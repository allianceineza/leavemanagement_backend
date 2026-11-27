import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth";
import { sendAnnouncement } from "../controllers/announcement";

const router = Router();

router.use(requireAuth);
const hr = requireRole("HR");

router.post("/", hr, sendAnnouncement);

export default router;