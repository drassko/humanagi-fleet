import { Component, type ReactNode } from "react";
import { SomethingWentWrongPage } from "./states/states";

/** Catches an error in a provider, above the router, so no page is ever blank (Goal 5). */
export class TopLevelBoundary extends Component<{ children: ReactNode }, { error: unknown }> {
  override state: { error: unknown } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  override render() {
    return this.state.error === null ? (
      this.props.children
    ) : (
      <SomethingWentWrongPage error={this.state.error} />
    );
  }
}
