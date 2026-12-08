/**
 * Manage Models stores every priced model, including image, video, audio and
 * embedding models used only for cost lookups. Pickers that run a chat
 * completion (Openground, chat settings, evaluation judges) must only offer
 * chat models. Rows without a type predate model types and are chat.
 */
export const MODEL_TYPE_CHAT = "chat";

export function isChatModel(model: { modelType?: string | null }): boolean {
	return !model.modelType || model.modelType === MODEL_TYPE_CHAT;
}
