// japa owns its surface event protocol; Pi 1.5 removed its experimental event API.
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, Message, Usage } from "@earendil-works/pi-ai";
import type { ConversationId, EntryRecord, JsonObject, SubmissionId, SubmissionRecord, TaskId, WatchEnd } from "@earendil-works/pi-durable";
import type { InboxItem } from "@earendil-works/pi-durable";
import type { CompactionStatus, ToolSlot } from "@earendil-works/pi-durable";
import type { AgentState, CompactionReason, Harness, ToolDiagnostic } from "@earendil-works/pi-durable";
import { type UsageState } from "@earendil-works/pi-durable";
type Block = AssistantMessage["content"][number];
type QueuedItem = {
    id: SubmissionId;
    mode: InboxItem["mode"];
};
/** One change to the in-flight assistant message, relative to that message. */
export type MessageChange = {
    type: "text_start" | "thinking_start" | "toolcall_start";
    contentIndex: number;
    block: Block;
} | {
    type: "text_delta" | "thinking_delta";
    contentIndex: number;
    delta: string;
} | {
    type: "toolcall_delta";
    contentIndex: number;
    path: readonly (string | number)[];
    delta: string;
} | {
    type: "block";
    contentIndex: number;
    block: Block;
} | {
    type: "message";
    message: AssistantMessage;
};
export type SnapshotEvent = {
    type: "snapshot";
    entries: readonly EntryRecord[];
    run?: {
        inputs: readonly SubmissionId[];
    };
    /** Current generation attempt: its in-flight partial, retry backoff, or deferred poll. */
    generation?: {
        attempt: number;
        message?: AssistantMessage;
        retry?: {
            at: number;
            error: string;
        };
        deferred?: {
            pollAt: number;
        };
    };
    tools: readonly ToolSlot[];
    /** `pi.live.compactions`: live compactions with their attempt and retry backoff. */
    compactions: readonly CompactionStatus[];
    inbox: readonly QueuedItem[];
    /** `pi.agent`; `{}` when absent. */
    agent: AgentState;
    usage: UsageState;
};
/** japa surface events. Live updates are projected from Pi conversation state and may fold commits. */
export type AgentEvent = SnapshotEvent | {
    type: "run_start";
    inputs: readonly SubmissionId[];
} | {
    type: "run_end";
    inputs: readonly SubmissionId[];
} | {
    type: "turn_start";
} | {
    type: "turn_end";
} | {
    type: "message_start";
    message: Message;
}
/** `usage` is the partial's current usage, as in the coding agent's JSON mode. */
 | {
    type: "message_update";
    usage: Usage;
    changes: readonly MessageChange[];
} | {
    type: "message_end";
    entry: EntryRecord;
} | {
    type: "tool_execution_start";
    toolCallId: string;
    toolName: string;
    args: JsonObject;
} | {
    type: "tool_execution_update";
    toolCallId: string;
    toolName: string;
    /** A front trim and then an append of the retained window, or its replacement. */
    output?: {
        trimStart?: number;
        append?: string;
    } | {
        set: string;
    };
    details?: JsonValue;
    diagnostics?: readonly ToolDiagnostic[];
}
/** `entry` is absent when the tool task faulted or was orphaned. */
 | {
    type: "tool_execution_end";
    toolCallId: string;
    toolName: string;
    entry?: EntryRecord;
} | {
    type: "inbox_update";
    items: readonly QueuedItem[];
} | {
    type: "submission";
    record: SubmissionRecord;
} | {
    type: "auto_retry_start";
    attempt: number;
    at: number;
    errorMessage: string;
} | {
    type: "auto_retry_end";
    attempt: number;
} | {
    type: "deferred_poll";
    pollAt: number;
} | {
    type: "entry_appended";
    entry: EntryRecord;
} | {
    type: "agent_changed";
    agent: AgentState;
} | {
    type: "usage_changed";
    usage: UsageState;
} | {
    type: "task_failed";
    taskId: TaskId;
    kind: string;
    message: string;
} | {
    type: "compaction_start";
    taskId: TaskId;
    reason: CompactionReason;
    blocking: boolean;
}
/** The task's receipt tells whether it produced a summary; the summary entry has its own events. */
 | {
    type: "compaction_end";
    taskId: TaskId;
    reason: CompactionReason;
};
