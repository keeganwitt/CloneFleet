import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CleanupFeedback } from "./CleanupFeedback";

describe("CleanupFeedback", () => {
  it("shows a single error inline and collapses multiple errors into a summary", () => {
    const { rerender } = render(
      <CleanupFeedback errors={[{ repo: "alpha", message: "git failed" }]} />,
    );
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("alpha · git failed");
    expect(alert.tagName).toBe("DIV");

    rerender(
      <CleanupFeedback
        errors={[
          { repo: "alpha", message: "git failed" },
          { repo: "beta", message: "missing .git" },
        ]}
      />,
    );
    const collapsed = screen.getByRole("alert");
    expect(collapsed.tagName).toBe("DETAILS");
    expect(collapsed).toHaveTextContent("2 repositories couldn't be analyzed");
    expect(collapsed).toHaveTextContent("alpha · git failed");
    expect(collapsed).toHaveTextContent("beta · missing .git");
  });

  it("summarizes warnings across repositories", () => {
    render(
      <CleanupFeedback
        errors={[]}
        warnings={[
          { repo: "alpha", message: "offline" },
          { repo: "alpha", message: "skipped submodule" },
          { repo: "beta", message: "offline" },
        ]}
      />,
    );
    expect(screen.getByText("3 warnings across 2 repositories")).toBeInTheDocument();
  });

  it("summarizes multiple action outcomes and dismisses them", async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    render(
      <CleanupFeedback
        errors={[]}
        results={[
          { item: "a", status: "succeeded", message: "Deleted a" },
          {
            item: "b",
            status: "skipped",
            reason: "changedSinceReview",
            message: "Changed since review",
          },
          { item: "c", status: "failed", message: "Permission denied" },
        ]}
        onDismissResults={onDismiss}
      />,
    );

    const banner = screen.getByRole("alert");
    expect(banner).toHaveTextContent("1 succeeded · 1 skipped · 1 failed");
    await user.click(screen.getByRole("button", { name: "Close results" }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("shows bulk worktree results in a dialog and returns focus to the opener", async () => {
    const user = userEvent.setup();
    render(
      <CleanupFeedback
        errors={[]}
        results={Array.from({ length: 102 }, (_, index) => ({
          item: `worktree-${index + 1}`,
          status: "succeeded",
          message: `Removed worktree ${index + 1}`,
        }))}
      />,
    );

    const banner = screen.getByRole("status");
    expect(banner).toHaveTextContent("102 succeeded");
    expect(screen.queryByText("Removed worktree 102")).not.toBeInTheDocument();

    const opener = screen.getByRole("button", { name: "View details" });
    await user.click(opener);

    const dialog = screen.getByRole("dialog", { name: "Cleanup results" });
    expect(banner).not.toContainElement(dialog);
    expect(dialog).toHaveTextContent("Removed worktree 102");

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(dialog).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});
