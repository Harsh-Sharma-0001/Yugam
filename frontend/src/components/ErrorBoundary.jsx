import { Component } from "react";
import { FiAlertTriangle, FiRefreshCw, FiHome } from "react-icons/fi";

class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, errorMessage: "" };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      errorMessage: error?.message || "An unexpected rendering error occurred.",
    };
  }

  componentDidCatch(error, errorInfo) {
    console.error("Studio ErrorBoundary caught an error:", error, errorInfo);
  }

  handleReload = () => {
    if (typeof this.props.onReload === "function") {
      this.props.onReload();
      return;
    }
    window.location.reload();
  };

  handleReturnHome = () => {
    window.location.href = "/dashboard";
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const studioTitle = this.props.studioTitle || "Yugam Studio";

    return (
      <div className="min-h-screen bg-[#F8F9FA] text-[#111318] flex items-center justify-center p-4 font-sans">
        <div className="max-w-lg w-full bg-white border border-gray-200 rounded-3xl shadow-xl overflow-hidden">
          {/* Obsidian Header Bar */}
          <div className="bg-[#111318] text-white px-6 py-5 flex items-center gap-3.5 border-b border-gray-800">
            <div className="w-10 h-10 rounded-xl bg-rose-500/15 border border-rose-500/30 flex items-center justify-center text-rose-400 shrink-0">
              <FiAlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wider text-gray-400">
                {studioTitle}
              </p>
              <h1 className="text-base font-bold text-white">
                Studio Recovery Mode
              </h1>
            </div>
          </div>

          {/* Body */}
          <div className="p-6 space-y-5">
            <div className="space-y-2">
              <p className="text-sm font-medium text-gray-800">
                Something interrupted the studio interface.
              </p>
              <p className="text-xs text-gray-500 leading-relaxed">
                Your session progress is safely preserved. Reload the studio to re-establish the workspace cleanly.
              </p>
            </div>

            {this.state.errorMessage && (
              <div className="bg-[#F8F9FA] border border-gray-200 rounded-xl px-3.5 py-2.5 text-xs text-gray-600 font-mono break-words">
                {this.state.errorMessage}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                onClick={this.handleReload}
                className="flex-1 inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#111318] hover:bg-black text-white text-xs font-bold transition shadow-sm cursor-pointer"
              >
                <FiRefreshCw className="w-3.5 h-3.5" />
                <span>Reload Studio</span>
              </button>

              <button
                type="button"
                onClick={this.handleReturnHome}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-white hover:bg-gray-50 text-gray-700 border border-gray-200 text-xs font-semibold transition cursor-pointer"
              >
                <FiHome className="w-3.5 h-3.5" />
                <span>Dashboard</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}

export default ErrorBoundary;
