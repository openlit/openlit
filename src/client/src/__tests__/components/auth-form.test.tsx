import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { signIn } from "next-auth/react";
import { AuthForm } from "@/components/(auth)/auth-form";

jest.mock("next-auth/react", () => ({
	signIn: jest.fn(),
	getProviders: jest.fn().mockResolvedValue({}),
}));
jest.mock("next/navigation", () => ({
	useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("posthog-js/react", () => ({
	usePostHog: () => ({ capture: jest.fn() }),
}));

describe("AuthForm", () => {
	beforeEach(() => {
		(signIn as jest.Mock).mockReset();
	});

	it("keeps the email and password after a failed sign-in", async () => {
		(signIn as jest.Mock).mockResolvedValue({ ok: false, error: "CredentialsSignin" });
		const { container } = render(<AuthForm type="login" />);
		const email = container.querySelector<HTMLInputElement>("#email")!;
		const password = container.querySelector<HTMLInputElement>("#password")!;
		fireEvent.change(email, { target: { value: "user@openlit.io" } });
		fireEvent.change(password, { target: { value: "wrong-password" } });
		fireEvent.submit(container.querySelector("form")!);

		await waitFor(() =>
			expect(signIn).toHaveBeenCalledWith(
				"login",
				expect.objectContaining({
					email: "user@openlit.io",
					password: "wrong-password",
					redirect: false,
				})
			)
		);
		// React 19 resets a form after a form action; a submit handler does not.
		await screen.findByText(/./, { selector: "div.text-red-600" });
		expect(email.value).toBe("user@openlit.io");
		expect(password.value).toBe("wrong-password");
	});

	it("submits the register provider on the register form", async () => {
		(signIn as jest.Mock).mockResolvedValue({ ok: false, error: "x" });
		const { container } = render(<AuthForm type="register" />);
		fireEvent.change(container.querySelector("#email")!, { target: { value: "new@openlit.io" } });
		fireEvent.change(container.querySelector("#password")!, { target: { value: "a-password" } });
		fireEvent.submit(container.querySelector("form")!);
		await waitFor(() =>
			expect(signIn).toHaveBeenCalledWith("register", expect.objectContaining({ email: "new@openlit.io" }))
		);
	});
});
