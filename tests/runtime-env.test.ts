import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";
import { readEnvVar, resolveHomeDir } from "@remnic/core/runtime/env";

test("readEnvVar returns string values from process env", () => {
  const previousHome = process.env.HOME;

  process.env.HOME = "/tmp/engram-home";
  try {
    assert.equal(readEnvVar("HOME"), "/tmp/engram-home");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("resolveHomeDir falls back to os.homedir when HOME is unset", () => {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;

  delete process.env.HOME;
  delete process.env.USERPROFILE;
  try {
    assert.equal(resolveHomeDir(), os.homedir());
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
});

test("resolveHomeDir falls back to USERPROFILE when HOME is unset (issue #3802)", () => {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;

  delete process.env.HOME;
  process.env.USERPROFILE = "/tmp/remnic-userprofile-home";
  try {
    assert.equal(resolveHomeDir(), "/tmp/remnic-userprofile-home");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
});

test("resolveHomeDir falls back to os.homedir when HOME is empty", () => {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;

  process.env.HOME = "";
  delete process.env.USERPROFILE;
  try {
    assert.equal(resolveHomeDir(), os.homedir());
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
  }
});

test("resolveHomeDir prefers a non-empty HOME value", () => {
  const previousHome = process.env.HOME;

  process.env.HOME = "/tmp/engram-home";
  try {
    assert.equal(resolveHomeDir(), "/tmp/engram-home");
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
