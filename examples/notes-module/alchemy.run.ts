import * as Cloudflare from "@alchemy.run/cloudflare";
import { OpenWorkspace, providers } from "@open-workspace/core/alchemy";
import { Email } from "@open-workspace/email/alchemy";
import * as Alchemy from "alchemy";

import { Notes } from "./modules/notes/alchemy.ts";

// A deployment with mail and the Notes module. Email() comes first: the first
// module's home is the app's "/".
export default Alchemy.Stack(
  "NotesExample",
  { providers: providers(), state: Cloudflare.state() },
  OpenWorkspace({
    hostname: "workspace.example.com",
    mailDomains: ["example.com"],
    modules: [Email(), Notes()],
  })
);
