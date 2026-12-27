import React from 'react';

export interface BrandIconProps {
  size?: number;
  strokeWidth?: number;
  className?: string;
  color?: string;
}

interface BrandFolderIconProps extends BrandIconProps {
  open?: boolean;
}

/**
 * Lite Agent Original Brand Iconography System
 * Uniform 24x24 geometric grid, consistent 1.65px linear stroke, rounded caps & joins,
 * distinctive faceted/orbital minimal language with zero third-party template reuse.
 */

export const BrandFolderIcon: React.FC<BrandFolderIconProps> = ({
  open = false,
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => {
  if (open) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className={className}
        aria-hidden="true"
      >
        <path
          d="M3 7.5C3 6.12 4.12 5 5.5 5H9.15C9.75 5 10.33 5.26 10.72 5.71L11.72 6.84C12.11 7.29 12.69 7.55 13.29 7.55H18.5C19.88 7.55 21 8.67 21 10.05V11"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M3 7.5V17C3 18.38 4.12 19.5 5.5 19.5H17.8C18.92 19.5 19.9 18.74 20.18 17.65L21.52 12.42C21.77 11.42 21.02 10.45 19.99 10.45H6.62C5.53 10.45 4.58 11.19 4.3 12.24L3 17"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
    >
      <path
        d="M3 7.5C3 6.12 4.12 5 5.5 5H9.15C9.75 5 10.33 5.26 10.72 5.71L11.72 6.84C12.11 7.29 12.69 7.55 13.29 7.55H18.5C19.88 7.55 21 8.67 21 10.05V17C21 18.38 19.88 19.5 18.5 19.5H5.5C4.12 19.5 3 18.38 3 17V7.5Z"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M3 10.1H21"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        opacity="0.4"
      />
    </svg>
  );
};

/**
 * Original "Thinking / 思考" Icon:
 * Faceted reasoning prism surrounded by asymmetric twin kinetic arcs.
 */
export const BrandThinkingIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M12 6.2L15.4 12L12 17.8L8.6 12L12 6.2Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M4.2 10.8C4.85 6.95 8.15 4 12.15 4C14.7 4 17 5.15 18.5 6.98"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
    <path
      d="M19.8 13.2C19.15 17.05 15.85 20 11.85 20C9.3 20 7 18.85 5.5 17.02"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
    <circle cx="12" cy="12" r="1.25" fill={color} />
  </svg>
);

/**
 * Original "Sign Out / 退出登录" Icon:
 * Geometric C-frame portal with stepped outbound vector arrow.
 */
export const BrandSignOutIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M13 4.5H7.5C5.84 4.5 4.5 5.84 4.5 7.5V16.5C4.5 18.16 5.84 19.5 7.5 19.5H13"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M9.5 12H19.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
    <path
      d="M16 8.5L19.5 12L16 15.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * Original "Sign In / 点击登录" Icon:
 * Matching geometric portal with inbound vector arrow.
 */
export const BrandSignInIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M11 4.5H16.5C18.16 4.5 19.5 5.84 19.5 7.5V16.5C19.5 18.16 18.16 19.5 16.5 19.5H11"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M4.5 12H14.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
    <path
      d="M11 8.5L14.5 12L11 15.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * Original "Tools & Orchestration / 工具与编排" Icon:
 * Paired modular execution nodes linked by a directional orchestration conduit.
 */
export const BrandToolsOrchestrationIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="3.75"
      y="4"
      width="6.5"
      height="6.5"
      rx="1.8"
      stroke={color}
      strokeWidth={strokeWidth}
    />
    <rect
      x="13.75"
      y="13.5"
      width="6.5"
      height="6.5"
      rx="1.8"
      stroke={color}
      strokeWidth={strokeWidth}
    />
    <path
      d="M10.25 7.25H15C16.1 7.25 17 8.15 17 9.25V13.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M7 10.5V14.75C7 15.85 7.9 16.75 9 16.75H13.75"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      opacity="0.55"
    />
  </svg>
);

/**
 * Original "Memory & Skills / 记忆与技能" Icon:
 * Stacked faceted memory strata representing persistent recall layers & skill modules.
 */
export const BrandMemorySkillsIcon: React.FC<BrandIconProps> = ({
  size = 16,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M12 4L20 8.5L12 13L4 8.5L12 4Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M4.8 12.6L12 16.6L19.2 12.6"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M6.4 16.4L12 19.5L17.6 16.4"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      opacity="0.55"
    />
  </svg>
);

/**
 * Original Execution Step Icon — Read File / 读取
 */
export const BrandStepReadIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M6 3.75H14.2L18.5 8.05V19.25C18.5 19.94 17.94 20.5 17.25 20.5H6.75C6.06 20.5 5.5 19.94 5.5 19.25V5C5.5 4.31 5.72 3.75 6 3.75Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M14 3.9V8.2H18.3"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M8.75 12.25H15.25M8.75 15.75H13.25"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Execution Step Icon — Run Command / 调用终端
 */
export const BrandStepCommandIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="3.5"
      y="4.5"
      width="17"
      height="15"
      rx="3"
      stroke={color}
      strokeWidth={strokeWidth}
    />
    <path
      d="M7.75 9.5L10.75 12L7.75 14.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M12.5 14.5H16.25"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Execution Step Icon — Edit File / 修改文件
 */
export const BrandStepEditIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M11.5 5H6.5C5.4 5 4.5 5.9 4.5 7V17.5C4.5 18.6 5.4 19.5 6.5 19.5H17C18.1 19.5 19 18.6 19 17.5V12.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M15.85 4.65L19.35 8.15L11.8 15.7L8.2 15.8L8.3 12.2L15.85 4.65Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * Original Execution Step Icon — Generic Tool / 调用工具
 */
export const BrandStepToolIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M12 3.75L19.1 7.85V16.15L12 20.25L4.9 16.15V7.85L12 3.75Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <circle cx="12" cy="12" r="2.25" stroke={color} strokeWidth={strokeWidth} />
  </svg>
);

/**
 * Original Execution Step Icon — Diff Review Drawer
 */
export const BrandStepDiffDrawerIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="3.75"
      y="4.5"
      width="16.5"
      height="15"
      rx="2.6"
      stroke={color}
      strokeWidth={strokeWidth}
    />
    <path
      d="M13.5 4.75V19.25"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
    <path
      d="M7.5 10H10.5M9 8.5V11.5M7.5 14.5H10.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Search Icon — Optical precision lens
 */
export const BrandStepSearchIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="10.75" cy="10.75" r="6.25" stroke={color} strokeWidth={strokeWidth} />
    <path
      d="M15.4 15.4L19.75 19.75"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Web Fetch Icon — Minimal meridian ring
 */
export const BrandStepWebIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="8" stroke={color} strokeWidth={strokeWidth} />
    <ellipse cx="12" cy="12" rx="3.6" ry="8" stroke={color} strokeWidth={strokeWidth} />
    <path d="M4.3 12H19.7" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
  </svg>
);

/**
 * Original Timer Icon — Kinetic minimal chronometer
 */
export const BrandTimerIcon: React.FC<BrandIconProps> = ({
  size = 13,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="12" cy="13" r="7.5" stroke={color} strokeWidth={strokeWidth} />
    <path
      d="M9.5 3.25H14.5M12 9V13L14.8 14.6"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * Original Tasks / 任务 Icon
 */
export const BrandTasksIcon: React.FC<BrandIconProps> = ({
  size = 16,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M4.5 6.75C4.5 5.51 5.51 4.5 6.75 4.5H17.25C18.49 4.5 19.5 5.51 19.5 6.75V14.25C19.5 15.49 18.49 16.5 17.25 16.5H10.5L6.5 19.5V16.5H6.75C5.51 16.5 4.5 15.49 4.5 14.25V6.75Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M8.5 9.25H15.5M8.5 12.25H12.75"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Account / 账号 Icon
 */
export const BrandAccountIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="12" cy="8.25" r="3.5" stroke={color} strokeWidth={strokeWidth} />
    <path
      d="M5.25 19.25C5.9 15.95 8.55 14 12 14C15.45 14 18.1 15.95 18.75 19.25"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Appearance / 外观与常规 Icon — Monochrome half-eclipse contrast ring
 */
export const BrandAppearanceIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="12" cy="12" r="7.75" stroke={color} strokeWidth={strokeWidth} />
    <path
      d="M12 4.25V19.75C16.28 19.75 19.75 16.28 19.75 12C19.75 7.72 16.28 4.25 12 4.25Z"
      fill={color}
      opacity="0.22"
    />
    <path d="M12 4.5V19.5" stroke={color} strokeWidth={strokeWidth} strokeLinecap="round" />
  </svg>
);

/**
 * Original Model Core / 模型 Icon — Faceted compute chip with precision pins
 */
export const BrandModelCoreIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="6.5"
      y="6.5"
      width="11"
      height="11"
      rx="2.2"
      stroke={color}
      strokeWidth={strokeWidth}
    />
    <path
      d="M12 9.4L14.2 12L12 14.6L9.8 12L12 9.4Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinejoin="round"
    />
    <path
      d="M9.5 3.75V6.5M14.5 3.75V6.5M9.5 17.5V20.25M14.5 17.5V20.25M3.75 9.5H6.5M3.75 14.5H6.5M17.5 9.5H20.25M17.5 14.5H20.25"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Multi-Agent / 多智能体 Icon — Tri-node constellation mesh
 */
export const BrandMultiAgentIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <circle cx="12" cy="5.75" r="2.25" stroke={color} strokeWidth={strokeWidth} />
    <circle cx="6.25" cy="17.25" r="2.25" stroke={color} strokeWidth={strokeWidth} />
    <circle cx="17.75" cy="17.25" r="2.25" stroke={color} strokeWidth={strokeWidth} />
    <path
      d="M10.9 7.8L7.4 15.1M13.1 7.8L16.6 15.1M8.5 17.25H15.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Reasoning Tier / 推理等级 Icon — Stepped precision intensity bars
 */
export const BrandReasoningTierIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M5.5 18.5V14.5M10 18.5V11M14.5 18.5V8M19 18.5V5.25"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

/**
 * Original Settings / 设置 Icon — Precision twin calibration rails
 */
export const BrandSettingsIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M4.5 8H9.5M14.5 8H19.5M4.5 16H14.5M19.5 16H19.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
    <circle cx="12" cy="8" r="2.25" stroke={color} strokeWidth={strokeWidth} />
    <circle cx="17" cy="16" r="2.25" stroke={color} strokeWidth={strokeWidth} />
  </svg>
);

/**
 * Original Permission Shields — Review vs Full Access
 */
export const BrandShieldReviewIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M12 3.75L18.75 6.5V11.8C18.75 15.85 15.92 18.85 12 20.25C8.08 18.85 5.25 15.85 5.25 11.8V6.5L12 3.75Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M9.4 12.1L11.2 13.9L14.8 10.1"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const BrandShieldFullIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M12 3.75L18.75 6.5V11.8C18.75 15.85 15.92 18.85 12 20.25C8.08 18.85 5.25 15.85 5.25 11.8V6.5L12 3.75Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M12 8.75V12.5"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
    <circle cx="12" cy="15.4" r="0.95" fill={color} />
  </svg>
);

/**
 * Round-10 File-Type Micro-Icons (Uniform 24x24 grid, 1.65px crisp linear stroke)
 */
export const BrandDocFileIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M6.5 3.75H14.1L18.5 8.15V18.75C18.5 19.58 17.83 20.25 17 20.25H7C6.17 20.25 5.5 19.58 5.5 18.75V4.75C5.5 4.2 5.95 3.75 6.5 3.75Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M13.9 3.9V8.3H18.3"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M8.75 12.2H15.25M8.75 15.6H13.4"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);

export const BrandMarkdownFileIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="3.25"
      y="5.25"
      width="17.5"
      height="13.5"
      rx="2.6"
      stroke={color}
      strokeWidth={strokeWidth}
    />
    <path
      d="M6.75 15V9.25L9.5 12.35L12.25 9.25V15"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M16.5 9.25V14.75M14.5 12.85L16.5 14.9L18.5 12.85"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const BrandCodeFileIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M6.5 3.75H14.1L18.5 8.15V18.75C18.5 19.58 17.83 20.25 17 20.25H7C6.17 20.25 5.5 19.58 5.5 18.75V4.75C5.5 4.2 5.95 3.75 6.5 3.75Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M13.9 3.9V8.3H18.3"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M10.4 11.75L8.4 13.75L10.4 15.75M13.6 11.75L15.6 13.75L13.6 15.75"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const BrandImageFileIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="3.75"
      y="4.5"
      width="16.5"
      height="15"
      rx="2.6"
      stroke={color}
      strokeWidth={strokeWidth}
    />
    <circle cx="9.2" cy="9.4" r="1.35" fill={color} />
    <path
      d="M4.6 16.9L9.4 12.1L12.7 15.4L15.4 12.7L19.4 16.9"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

export const BrandVideoFileIcon: React.FC<BrandIconProps> = ({
  size = 14,
  strokeWidth = 1.65,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="3.75"
      y="4.75"
      width="16.5"
      height="14.5"
      rx="2.6"
      stroke={color}
      strokeWidth={strokeWidth}
    />
    <path
      d="M10 9.15L15.2 12L10 14.85V9.15Z"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinejoin="round"
    />
  </svg>
);

/**
 * Round-11 Item 1: Workspace Add/Create Folder Icon (Folder-Plus)
 * Rounded folder silhouette with crisp linear `+` badge at top-right (1.5px stroke).
 */
export const BrandFolderPlusIcon: React.FC<BrandIconProps> = ({
  size = 15,
  strokeWidth = 1.5,
  className,
  color = 'currentColor',
}) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <path
      d="M13 7.55H11.8C11.2 7.55 10.62 7.29 10.23 6.84L9.25 5.71C8.86 5.26 8.28 5 7.68 5H5.5C4.12 5 3 6.12 3 7.5V17C3 18.38 4.12 19.5 5.5 19.5H18.5C19.88 19.5 21 18.38 21 17V12.2"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <path
      d="M18.25 4.25V9.75M15.5 7H21"
      stroke={color}
      strokeWidth={strokeWidth}
      strokeLinecap="round"
    />
  </svg>
);
