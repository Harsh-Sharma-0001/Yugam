import express from "express";

import {
  deleteResume,
  getResume,
  getResumeRoles,
  uploadResume,
} from "../controllers/resume.controller.js";

import { upload } from "../middleware/multer.js";

const resumeRouter = express.Router();

resumeRouter.get("/roles", getResumeRoles);

resumeRouter.post(
  "/upload",
  upload.single("resume"),
  uploadResume
);

resumeRouter.post(
  "/score",
  upload.single("resume"),
  uploadResume
);

resumeRouter.get("/get-resume", getResume);
resumeRouter.delete("/delete", deleteResume);
resumeRouter.delete("/", deleteResume);

export default resumeRouter;