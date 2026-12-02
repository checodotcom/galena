// Proyectos del portafolio. La fuente es projects.json, en el orden en que
// deben mostrarse (el carril y el "siguiente caso" lo siguen tal cual).
// Lo que no tiene dato real va como null: la página lo marca como pendiente,
// nunca se inventa.
import data from './projects.json';

export interface Project {
  name: string;
  slug: string;
  sector: string;
  services: string[];
  // Trabajo propio o propuesta no contratada, no de un cliente: lleva la etiqueta «Demo».
  demo: boolean;
  year: number;
  month: number; // 1–12
  desc: string;
  url: string | null; // sitio en vivo; sin URL no se muestra el enlace
  image: string | null; // portada 1400 × 865 en /public/proyectos
  imageSm: string | null; // 700 px, para srcset
  challenge: string | null;
  work: string | null;
  result: string | null;
  metric: { value: string; label: string } | null;
}

const MONTHS = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];

export const formatDate = (p: Pick<Project, 'year' | 'month'>) => `${MONTHS[p.month - 1]} ${p.year}`;

export const projects = data as Project[];
