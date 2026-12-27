/**
 * @jest-environment jsdom
 */

import React from "react";
import { render, screen, waitFor } from "@testing-library/react";

const mockFireRequest = jest.fn();

jest.mock("@/store", () => ({
	useRootStore: jest.fn(),
}));

const mockUseFetchWrapper = jest.fn(() => ({
	data: null as any,
	fireRequest: mockFireRequest,
	isLoading: false,
}));

jest.mock("@/utils/hooks/useFetchWrapper", () => ({
	__esModule: true,
	default: () => mockUseFetchWrapper(),
}));

jest.mock("posthog-js/react", () => ({
	usePostHog: () => ({ capture: jest.fn() }),
}));

jest.mock("@/components/(playground)/vault/form", () => ({
	__esModule: true,
	default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock("@/components/(playground)/feature-page-header", () => ({
	__esModule: true,
	default: () => <div data-testid="feature-header" />,
}));

import { useRootStore } from "@/store";
import ProviderConfigDialog from "@/components/(playground)/openground/provider-config-dialog";
import DynamicProviderGrid from "@/components/(playground)/openground/dynamic-provider-grid";
import ChatSettingsForm from "@/components/(playground)/chat/chat-settings-form";
import EvaluationConfiguration from "@/components/(playground)/evaluations/evaluation-configuration";

const XINDU_PROVIDER = {
	providerId: "xindu",
	displayName: "Xindu",
	description: "OpenAI-compatible unified gateway for frontier LLM models",
	requiresVault: true,
	configSchema: {},
	supportedModels: [
		{
			id: "deepseek-v3.2",
			displayName: "DeepSeek V3.2",
			contextWindow: 163840,
			inputPricePerMToken: 0.27,
			outputPricePerMToken: 1.1,
		},
	],
};

const OPENAI_COMPAT_PROVIDER = {
	providerId: "openai-compatible",
	displayName: "OpenAI-compatible",
	description: "Self-hosted server",
	requiresVault: false,
	baseUrl: "http://localhost:11434/v1",
	configSchema: {},
	supportedModels: [],
};

const STABLE_EVAL_CONFIG = {
	id: "eval-1",
	provider: "xindu",
	model: "deepseek-v3.2",
	vaultId: "vault-1",
	auto: false,
	recurringTime: "",
	meta: "{}",
};

const STABLE_PROVIDERS = [XINDU_PROVIDER];

describe("Provider API key external links and brand icons", () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockUseFetchWrapper.mockImplementation(() => ({
			data: null,
			fireRequest: mockFireRequest,
			isLoading: false,
		}));
		(useRootStore as unknown as jest.Mock).mockImplementation((selector) =>
			selector({
				openground: {
					availableProviders: [XINDU_PROVIDER, OPENAI_COMPAT_PROVIDER],
					selectedProvidersNew: [],
					loadAvailableProviders: jest.fn(),
					addProviderNew: jest.fn(),
				},
			})
		);
	});

	it("renders Xindu brand SVG and clickable Get API key link to https://xindu.xyz in OpenGround ProviderConfigDialog", () => {
		render(
			<ProviderConfigDialog
				providerId="xindu"
				open={true}
				onOpenChange={jest.fn()}
				onComplete={jest.fn()}
			/>
		);

		const icon = screen.getByRole("img", { name: "Xindu" });
		expect(icon).toBeInTheDocument();

		const link = screen.getByRole("link", { name: /Get API key/i });
		expect(link).toHaveAttribute("href", "https://xindu.xyz");
		expect(link).toHaveAttribute("target", "_blank");
		expect(link).toHaveAttribute("rel", "noopener noreferrer");
	});

	it("omits Get API key link for keyless openai-compatible provider in ProviderConfigDialog", () => {
		render(
			<ProviderConfigDialog
				providerId="openai-compatible"
				open={true}
				onOpenChange={jest.fn()}
				onComplete={jest.fn()}
			/>
		);

		expect(screen.queryByRole("link", { name: /Get API key/i })).toBeNull();
	});

	it("renders Xindu brand SVG icon in OpenGround DynamicProviderGrid", () => {
		render(<DynamicProviderGrid />);
		expect(screen.getByText("Xindu")).toBeInTheDocument();
		expect(screen.getByRole("img", { name: "Xindu" })).toBeInTheDocument();
	});

	it("renders clickable Get API key link to https://xindu.xyz in ChatSettingsForm when Xindu is selected", async () => {
		global.fetch = jest.fn((input: RequestInfo | URL) => {
			const url = String(input);
			if (url.includes("/api/chat/config")) {
				return Promise.resolve({
					ok: true,
					json: async () => ({
						data: {
							provider: "xindu",
							model: "deepseek-v3.2",
							vaultId: "vault-1",
						},
					}),
				});
			}
			if (url.includes("/api/openground/providers")) {
				return Promise.resolve({
					ok: true,
					json: async () => [XINDU_PROVIDER],
				});
			}
			return Promise.resolve({
				ok: true,
				json: async () => [{ id: "vault-1", key: "XINDU_API_KEY" }],
			});
		}) as unknown as typeof fetch;

		render(<ChatSettingsForm />);

		await waitFor(() => {
			const link = screen.getByRole("link", { name: /Get API key/i });
			expect(link).toHaveAttribute("href", "https://xindu.xyz");
			expect(link).toHaveAttribute("target", "_blank");
			expect(link).toHaveAttribute("rel", "noopener noreferrer");
		});
	});

	it("renders clickable Get API key link to https://xindu.xyz in EvaluationConfiguration when Xindu is configured", () => {
		let callIndex = 0;
		mockUseFetchWrapper.mockImplementation(() => {
			callIndex += 1;
			// 1: config, 2: saveConfig, 3: getVaultKeys, 4: providers
			const mod = ((callIndex - 1) % 4) + 1;
			if (mod === 1) {
				return {
					data: STABLE_EVAL_CONFIG,
					fireRequest: mockFireRequest,
					isLoading: false,
				};
			}
			if (mod === 4) {
				return {
					data: STABLE_PROVIDERS,
					fireRequest: mockFireRequest,
					isLoading: false,
				};
			}
			return {
				data: null,
				fireRequest: mockFireRequest,
				isLoading: false,
			};
		});

		render(<EvaluationConfiguration />);

		const link = screen.getByRole("link", { name: /Get API key/i });
		expect(link).toHaveAttribute("href", "https://xindu.xyz");
		expect(link).toHaveAttribute("target", "_blank");
		expect(link).toHaveAttribute("rel", "noopener noreferrer");
	});
});
