// @vitest-environment jsdom
import { cleanup, configure, render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { checkGeneratedUi, saveGeneratedUi } from "@zeke/shared/generatedUi";
import { afterEach, expect, it, vi } from "vitest";
import { GeneratedQuestion } from "../src/renderer/lib/generatedUi/generated-question.tsx";

const reported = vi.hoisted(() => vi.fn<(error: unknown) => void>());

vi.mock("../src/renderer/lib/analyticsClient.ts", () => ({ analyticsException: reported }));
vi.mock("../src/renderer/components/ui/separator.tsx", () => ({
  Separator: () => {
    throw new Error("Could not draw this part");
  },
}));

// The first question loads json-render and the components, which on a busy
// machine takes longer than the one second a wait is given.
configure({ asyncUtilTimeout: 10_000 });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows the whole question as words when one part of it throws, and leaves the page alone", async () => {
  // React and json-render each log what they catch.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const check = checkGeneratedUi({
    root: "card",
    elements: {
      card: { type: "Stack", children: ["title", "line", "name"] },
      title: { type: "Heading", props: { text: "Launch" } },
      line: { type: "Divider" },
      name: { type: "TextField", props: { id: "name", label: "Who signs it off?" } },
    },
  });
  if (!check.ok) {
    throw new Error(check.errors.join("\n"));
  }
  const onSend = vi.fn<(answers: object) => void>();
  const { rerender } = render(
    <main>
      <p>The rest of the thread</p>
      <GeneratedQuestion
        questionKey="one"
        saved={saveGeneratedUi(check.spec)}
        onSend={onSend}
        onSkip={() => undefined}
      />
    </main>,
  );
  const box = await screen.findByRole(
    "textbox",
    { name: "Your answer" },
    // It loads json-render first.
    { timeout: 10_000 },
  );
  expect(screen.getByText("The rest of the thread")).toBeTruthy();
  expect(screen.getByText("Launch")).toBeTruthy();
  expect(screen.getByText("Who signs it off?")).toBeTruthy();
  expect(screen.queryByRole("heading")).toBeNull();
  expect(reported).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: "Could not draw this part" }),
  );
  const user = userEvent.setup();
  await user.type(box, "Ada");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(onSend).toHaveBeenCalledWith({ answer: "Ada" });

  // Whoever has to know that no option was offered is told apart from `onSend`.
  const saving = Promise.withResolvers<void>();
  const onSendWords = vi
    .fn<(words: string) => Promise<void>>()
    .mockReturnValueOnce(saving.promise)
    .mockResolvedValue(undefined);
  rerender(
    <GeneratedQuestion
      questionKey="two"
      saved={saveGeneratedUi(check.spec)}
      onSend={onSend}
      onSendWords={onSendWords}
      onSkip={() => undefined}
    />,
  );
  await user.type(await screen.findByRole("textbox", { name: "Your answer" }), "Grace");
  await user.click(screen.getByRole("button", { name: "Send" }));
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(onSendWords).toHaveBeenCalledExactlyOnceWith("Grace");
  // It could not be saved, so it can be sent again.
  saving.reject(new Error("Not saved"));
  await waitFor(() => expect(reported).toHaveBeenCalledTimes(2));
  await user.click(screen.getByRole("button", { name: "Send" }));
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(onSendWords).toHaveBeenCalledTimes(2);
  expect(onSend).toHaveBeenCalledOnce();
});
