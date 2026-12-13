import { describe, expect, it } from "vitest";
import { abbreviate, describeFrame, formatFrameLine, inspectFrame, parseFrameScript } from "./frames.js";

describe("inspectFrame", () => {
  it("classifies a CALL", () => {
    expect(inspectFrame('[2,"a1","Heartbeat",{}]')).toEqual({ kind: "CALL", uniqueId: "a1", action: "Heartbeat", payload: {} });
  });

  it("classifies a CALLRESULT", () => {
    expect(inspectFrame('[3,"a1",{"currentTime":"x"}]')).toEqual({ kind: "CALLRESULT", uniqueId: "a1", payload: { currentTime: "x" } });
  });

  it("classifies a CALLERROR", () => {
    expect(inspectFrame('[4,"a1","NotImplemented","nope",{}]')).toEqual({
      kind: "CALLERROR",
      uniqueId: "a1",
      errorCode: "NotImplemented",
      errorDescription: "nope",
      payload: {},
    });
  });

  it.each([
    ["{", "not valid JSON"],
    ['{"a":1}', "not a JSON array"],
    ['[2,"a"]', "array has fewer than 3 elements"],
    ['[2,7,"Heartbeat",{}]', "unique id is not a non-empty string"],
    ['[2,"","Heartbeat",{}]', "unique id is not a non-empty string"],
    ['[2,"a","Heartbeat"]', "CALL must have 4 elements"],
    ['[2,"a","Heartbeat",{},1]', "CALL must have 4 elements"],
    ['[2,"a","",{}]', "CALL action is not a non-empty string"],
    ['[2,"a","Heartbeat",[]]', "CALL payload is not an object"],
    ['[3,"a",null]', "CALLRESULT payload is not an object"],
    ['[3,"a",{},1]', "CALLRESULT must have 3 elements"],
    ['[4,"a","X","d"]', "CALLERROR must have 5 elements"],
    ['[4,"a","","d",{}]', "CALLERROR error code is not a non-empty string"],
    ['[4,"a","X",1,{}]', "CALLERROR description is not a string"],
    ['[4,"a","X","d",[]]', "CALLERROR details is not an object"],
    ['[7,"a","Heartbeat",{}]', "unsupported message type id 7"],
    ['["2","a","Heartbeat",{}]', 'unsupported message type id "2"'],
  ])("reports %s as INVALID (%s) without throwing", (raw, problem) => {
    const frame = inspectFrame(raw);
    expect(frame.kind).toBe("INVALID");
    expect(frame.problem).toBe(problem);
  });

  it("keeps the unique id on an invalid frame when it is readable", () => {
    expect(inspectFrame('[9,"abc",{}]').uniqueId).toBe("abc");
  });

  it("describes frames briefly", () => {
    expect(describeFrame(inspectFrame('[4,"a","NotImplemented","",{}]'))).toBe("CALLERROR NotImplemented id=a");
    expect(describeFrame(inspectFrame('[2,"a","Heartbeat",{}]'))).toBe("CALL Heartbeat id=a");
    expect(describeFrame(inspectFrame('[3,"a",{}]'))).toBe("CALLRESULT id=a");
    expect(describeFrame(inspectFrame("nope"))).toBe("INVALID (not valid JSON)");
  });
});

describe("parseFrameScript", () => {
  it("returns one frame per line and skips blanks and # comments", () => {
    const script = ["# boot first", '[2,"1","BootNotification",{}]', "", "   ", "  # indented comment", '[2,"2","Heartbeat",{}]'].join("\n");
    expect(parseFrameScript(script)).toEqual(['[2,"1","BootNotification",{}]', '[2,"2","Heartbeat",{}]']);
  });

  it("keeps frames verbatim, including whitespace and malformed JSON", () => {
    const script = '  [2, "1", "Heartbeat", {}]  \n[2,"2","Heartbeat",{\n[7,"3"]';
    expect(parseFrameScript(script)).toEqual(['  [2, "1", "Heartbeat", {}]  ', '[2,"2","Heartbeat",{', '[7,"3"]']);
  });

  it("strips only the CR of CRLF line endings", () => {
    expect(parseFrameScript('[2,"1","Heartbeat",{}]\r\n[3,"x",{}]\r\n')).toEqual(['[2,"1","Heartbeat",{}]', '[3,"x",{}]']);
  });

  it("returns nothing for an empty script", () => {
    expect(parseFrameScript("")).toEqual([]);
  });
});

describe("formatting", () => {
  it("abbreviates only long text", () => {
    expect(abbreviate("short", 10)).toBe("short");
    expect(abbreviate("x".repeat(15), 10)).toBe(`${"x".repeat(10)}… (+5 chars)`);
  });

  it("prefixes lines with an ISO timestamp and direction", () => {
    const at = new Date("2026-12-13T10:00:00.123Z");
    expect(formatFrameLine(at, "received", '[3,"1",{}]')).toBe('2026-12-13T10:00:00.123Z << [3,"1",{}]');
    expect(formatFrameLine(at, "sent", "x")).toBe("2026-12-13T10:00:00.123Z >> x");
    expect(formatFrameLine(at, "event", "closed")).toBe("2026-12-13T10:00:00.123Z -- closed");
  });
});
