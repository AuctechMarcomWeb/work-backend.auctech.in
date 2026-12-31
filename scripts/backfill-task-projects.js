#!/usr/bin/env node
"use strict";

/*
 * Backfill older employee-created tasks that were saved without a project.
 * Resolution order:
 *   1) milestoneId -> milestone.projectId
 *   2) legacy projectName / project / projectCode -> exact project name/code
 *
 * Default is a dry run. Use --apply to write changes.
 * Ambiguous or unresolvable tasks are printed for manual review.
 */
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const env = require("../src/config/env");
const Deliverable = require("../src/models/Deliverable.model");
const Milestone = require("../src/models/Milestone.model");
const Project = require("../src/models/Project.model");

async function main() {
  if (!env.MONGO_URI) throw new Error("MONGO_URI is missing from .env");
  await mongoose.connect(env.MONGO_URI, env.MONGO_DB_NAME ? { dbName: env.MONGO_DB_NAME } : {});
  const [projects, milestones, tasks] = await Promise.all([
    Project.find({}).lean(),
    Milestone.find({}).lean(),
    Deliverable.find({ $or: [{ projectId: null }, { projectId: { $exists: false } }] }).lean()
  ]);
  const byMilestone = new Map(milestones.map(m => [String(m.id), m]));
  const mapArg = process.argv.find(a => a.startsWith("--map-file="));
  const mapPath = mapArg ? path.resolve(process.cwd(), mapArg.slice("--map-file=".length)) : null;
  const manualMap = mapPath ? JSON.parse(fs.readFileSync(mapPath, "utf8")) : {};
  const exactProject = value => projects.find(p =>
    String(p.name || "").trim().toLowerCase() === String(value || "").trim().toLowerCase() ||
    String(p.code || "").trim().toLowerCase() === String(value || "").trim().toLowerCase()
  );
  const updates = [];
  const unresolved = [];
  for (const task of tasks) {
    let project = manualMap[String(task.id)] != null
      ? projects.find(p => Number(p.id) === Number(manualMap[String(task.id)]))
      : null;
    if (!project) project = task.milestoneId != null ? (byMilestone.get(String(task.milestoneId)) && projects.find(p => Number(p.id) === Number(byMilestone.get(String(task.milestoneId)).projectId))) : null;
    if (!project) project = exactProject(task.projectName || task.project || task.projectCode);
    if (project) updates.push({ task, project });
    else unresolved.push(task);
  }
  console.log(`Tasks without project: ${tasks.length}`);
  console.log(`Can safely map: ${updates.length}`);
  console.log(`Need manual mapping: ${unresolved.length}`);
  updates.forEach(({ task, project }) => console.log(`  ${task.id} | ${task.title} -> ${project.name} (#${project.id})`));
  unresolved.forEach(task => console.log(`  UNRESOLVED ${task.id} | ${task.title} | milestone=${task.milestoneId || "-"}`));
  if (process.argv.includes("--apply")) {
    for (const { task, project } of updates) {
      await Deliverable.updateOne({ _id: task._id }, { $set: { projectId: project.id } });
    }
    console.log(`Applied ${updates.length} project assignments.`);
  } else {
    console.log("Dry run only. Re-run with --apply to save these mappings.");
  }
  await mongoose.disconnect();
}
main().catch(async err => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exitCode = 1;
});
