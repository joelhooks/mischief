import { Schema } from "effect";
export declare const BudgetExhaustedRefusal: Schema.TaggedStruct<"BudgetExhausted", {
    readonly limit: Schema.Int;
}>;
export declare const StepRefusal: Schema.Union<readonly [Schema.TaggedStruct<"NeedsTool", {
    readonly tool: Schema.Literals<readonly ["web_search", "web_fetch", "github_search", "github_read"]>;
}>, Schema.TaggedStruct<"BudgetExhausted", {
    readonly limit: Schema.Int;
}>]>;
declare const StepFailed_base: Schema.Class<StepFailed, Schema.TaggedStruct<"StepFailed", {
    readonly key: Schema.String;
    readonly reason: Schema.String;
    readonly refusal: Schema.optionalKey<Schema.Union<readonly [Schema.TaggedStruct<"NeedsTool", {
        readonly tool: Schema.Literals<readonly ["web_search", "web_fetch", "github_search", "github_read"]>;
    }>, Schema.TaggedStruct<"BudgetExhausted", {
        readonly limit: Schema.Int;
    }>]>>;
}>, import("effect/Cause").YieldableError>;
export declare class StepFailed extends StepFailed_base {
    get message(): string;
}
export interface StepCall {
    readonly epoch: number;
    readonly key: string;
    readonly runId: string;
    readonly visit: number;
}
export {};
//# sourceMappingURL=step-failed.d.ts.map