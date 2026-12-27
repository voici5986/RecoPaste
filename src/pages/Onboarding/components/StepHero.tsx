import type { FC, ReactNode } from "react";
import { cn } from "@/utils/cn";

interface StepHeroProps {
  description: ReactNode;
  icon: ReactNode;
  iconClassName?: string;
  title: ReactNode;
}

const StepHero: FC<StepHeroProps> = (props) => {
  const { description, icon, iconClassName, title } = props;

  return (
    <header className="flex shrink-0 flex-col items-center text-center">
      <div
        className={cn(
          "text-ant-primary mb-3 flex size-12 items-center justify-center overflow-hidden text-4xl leading-none",
          iconClassName,
        )}
      >
        {icon}
      </div>
      <h1 className="text-ant-text m-0 text-2xl leading-tight font-semibold">
        {title}
      </h1>
      <p className="text-ant-secondary m-0 mt-2 text-sm leading-relaxed">
        {description}
      </p>
    </header>
  );
};

export default StepHero;
