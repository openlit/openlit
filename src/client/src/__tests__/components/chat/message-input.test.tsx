import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import MessageInput from "@/components/(playground)/chat/message-input";

function renderInput() {
	const onSubmit = jest.fn();
	render(
		<MessageInput
			value="先週のエラーを教えて"
			onChange={jest.fn()}
			onSubmit={onSubmit}
			isLoading={false}
		/>
	);
	return { textarea: screen.getByRole("textbox"), onSubmit };
}

describe("MessageInput", () => {
	it("sends on Enter", () => {
		const { textarea, onSubmit } = renderInput();

		fireEvent.keyDown(textarea, { key: "Enter" });

		expect(onSubmit).toHaveBeenCalledTimes(1);
	});

	it.each([
		["Chrome and Firefox", { isComposing: true }],
		["Safari", { keyCode: 229 }],
	])(
		"leaves the Enter that confirms an input method conversion alone in %s",
		(_browser, init) => {
			const { textarea, onSubmit } = renderInput();
			const enter = createEvent.keyDown(textarea, { key: "Enter", ...init });

			fireEvent(textarea, enter);

			expect(onSubmit).not.toHaveBeenCalled();
			expect(enter.defaultPrevented).toBe(false);
		}
	);
});
