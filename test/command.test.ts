import { expect, test } from "vitest";
import { parseCommand } from "../src/poller/command.js";

test.each([
  ["/bellhop build", "build", ""],
  ["/bellhop build add dark mode", "build", "add dark mode"],
  ["/bellhop plan\nrepo: me/app\r\nmore", "plan", "repo: me/app\nmore"],
  ["/bellhop retry yes \n\nand this", "retry", "yes \n\nand this"],
  ["/bellhop", undefined, ""],
  ["/bellhop Build", undefined, ""],
  ["/bellhop deploy now", undefined, "now"],
])("reads %j", (body, verb, notes) => {
  expect(parseCommand(body)).toEqual({ verb, notes });
});

test.each(["", "hello", " /bellhop build", "/Bellhop build", "/bellhops build", "hi\n/bellhop build", "> /bellhop build"])(
  "%j is not a command",
  (body) => {
    expect(parseCommand(body)).toBeUndefined();
  },
);
