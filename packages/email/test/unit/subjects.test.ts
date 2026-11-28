import { describe, expect, it } from "bun:test";

import {
  baseSubject,
  forwardSubject,
  replySubject,
} from "@open-workspace/email/shared/mail.ts";

describe("subjects", () => {
  it.each([
    ["Lunch", "Lunch"],
    ["Re: Lunch", "Lunch"],
    ["RE: Lunch", "Lunch"],
    ["re:Lunch", "Lunch"],
    ["RE : Lunch", "Lunch"],
    ["Re[2]: Lunch", "Lunch"],
    ["Re[12]: Lunch", "Lunch"],
    ["Re(3): Lunch", "Lunch"],
    ["Fwd: Lunch", "Lunch"],
    ["FWD: Lunch", "Lunch"],
    ["Fw: Lunch", "Lunch"],
    ["FW: Lunch", "Lunch"],
    ["AW: Lunch", "Lunch"],
    ["WG: Lunch", "Lunch"],
    ["SV: Lunch", "Lunch"],
    ["Re: Fwd: Re: Lunch", "Lunch"],
    ["Re: AW: Fw: Lunch", "Lunch"],
    ["Re:Re:Re: Lunch", "Lunch"],
    ["  Re:   Lunch", "Lunch"],
    ["Re: ", ""],
    ["Lunch: Re: menu", "Lunch: Re: menu"],
    ["Re: Lunch Re: menu", "Lunch Re: menu"],
    ["Review: draft", "Review: draft"],
    ["Fwd draft", "Fwd draft"],
    ["Sven: hello", "Sven: hello"],
    ["Away: until Monday", "Away: until Monday"],
    ["Re[x]: Lunch", "Re[x]: Lunch"],
  ])("baseSubject(%j) → %j", (subject, expected) => {
    expect(baseSubject(subject)).toBe(expected);
  });

  it.each([
    ["Lunch", "Re: Lunch", "Fwd: Lunch"],
    ["Re: Lunch", "Re: Lunch", "Fwd: Lunch"],
    ["Fw: Re[2]: Lunch", "Re: Lunch", "Fwd: Lunch"],
    ["AW: SV: Lunch", "Re: Lunch", "Fwd: Lunch"],
    ["", "Re: ", "Fwd: "],
  ])("%j → %j, %j", (subject, reply, forward) => {
    expect(replySubject(subject)).toBe(reply);
    expect(forwardSubject(subject)).toBe(forward);
  });
});
